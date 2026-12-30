import { estimateSize, IMAGE_HEAD_LIMIT, imageSize, type IImageSize } from './imageSize.ts';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { ID_ALPHABET } from '../common/ids.ts';

/** 能进上下文的图片格式，按文件开头的字节判断。 */
const IMAGE_TYPES = [
	{ mimeType: 'image/png', extension: 'png', matches: (bytes: Buffer) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
	{ mimeType: 'image/jpeg', extension: 'jpg', matches: (bytes: Buffer) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
	{ mimeType: 'image/gif', extension: 'gif', matches: (bytes: Buffer) => bytes.toString('ascii', 0, 4) === 'GIF8' },
	{ mimeType: 'image/webp', extension: 'webp', matches: (bytes: Buffer) => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' },
] as const;

/** 上下文里引用资源的图片写成这个前缀加资源 ID，发请求前再换成图片内容。 */
const RESOURCE_URL_PREFIX = 'resource:';

/** 模型不能看图时，上下文里的图片换成这句说明。预览也用这一句，两边不能各写一种说法。 */
const IMAGE_OMITTED = '[Image omitted: the current model does not support images]';
/**
 * 资源读不出图片时的说明。readImage 返回 undefined 有三种来源：路径不合法、读文件失败、认不出图片格式，
 * 「文件已不存在」只覆盖了第二种，文件在但格式不认识时模型会被误导。
 */
const IMAGE_MISSING = '[Image unavailable: the file could not be read or its format is unsupported]';

/**
 * 资源文件名的长度。比 ID 长：ID 生成时能查重、撞了就重新抽，资源的名字由内容定，撞了只能加长。
 * 两份不同的内容撞了名时，后存的多取一位，直到不冲突。
 */
const NAME_LENGTH = 8;
/** SHA-256 的 256 比特按 5 比特一位，最多写成 51 位。 */
const MAX_NAME_LENGTH = 51;
/** 资源文件名：按内容算出的短名。 */
const NAME = `[${ID_ALPHABET}]{${NAME_LENGTH},${MAX_NAME_LENGTH}}`;
const IMAGE_ID = new RegExp(`^${NAME}\\.[a-z]+$`);
const ATTACHMENT_ID = new RegExp(`^attachments/${NAME}/[^/\\\\]+$`);

/** 认出图片格式；不是支持的图片时返回 undefined。 */
export function detectImage(bytes: Buffer): { mimeType: string; extension: string } | undefined {
	return IMAGE_TYPES.find(type => type.matches(bytes));
}

interface IImageInfo {
	readonly revision: string;
	readonly display: string;
	readonly mime: string;
	readonly pixels?: IImageSize;
}

/** 随本次逻辑输入传递，不存图片正文。正式读取时用实际字节的元数据替换预估值。 */
export type ImageMetadata = Map<string, IImageInfo | undefined>;
export interface IImageStats {
	count: number;
	base64Bytes: number;
	changed?: Set<string>;
}

function imageInfo(bytes: Buffer, size: number, stat: { mtimeMs: number; ctimeMs: number }): IImageInfo | undefined {
	const type = detectImage(bytes);
	if (!type) return;
	return { mime: type.mimeType, revision: `${size}:${stat.mtimeMs}:${stat.ctimeMs}`, pixels: imageSize(bytes.subarray(0, IMAGE_HEAD_LIMIT)), display: `[Image | ${type.mimeType} | ${kiloBytes(size)}]` };
}

/**
 * 工具结果里的图片和消息附件，按内容命名存成文件，时间线和消息里只记资源 ID（相对资源目录的路径）。同样的内容只存一份。
 * 工具结果的图片是 `<名字>.<扩展名>`；附件保留原文件名，是 `attachments/<名字>/<文件名>`。名字是内容的 SHA-256
 * 用 ID 的字母表写成的前 8 位：模型要把路径原样抄进工具参数、带进摘要，越短越不容易抄错。见运行时设计第 8 部分「资源文件」。
 */
export class Resources {
	// 仅保留最近读过的元数据，不缓存文件内容；不同请求间重验文件修订。
	private readonly headers = new Map<string, IImageInfo>();
	private readonly directory: string;

	constructor(directory: string) {
		this.directory = directory;
		mkdirSync(directory, { recursive: true });
	}

	/** 保存一张工具结果里的图片，带上来源和存图片的文件。不是支持的图片格式时报错。 */
	toolImage(bytes: Buffer, source: string): IToolImage {
		const id = this.saveImage(bytes);
		return { ...resourceImage(id), source, path: resolve(this.directory, id) };
	}

	/** 保存一张图片，返回资源 ID。不是支持的图片格式时报错。 */
	saveImage(bytes: Buffer): string {
		const type = detectImage(bytes);
		if (!type) throw new Error('不支持的图片格式');
		for (const name of names(bytes)) {
			const id = `${name}.${type.extension}`;
			const path = join(this.directory, id);
			if (!existsSync(path)) {
				writeFileSync(path, bytes);
				return id;
			}
			if (sameContent(path, bytes)) return id;
		}
		throw new Error('资源文件名冲突');
	}

	/** 保存一个附件文件，返回资源 ID。文件名要先检查过。 */
	saveFile(bytes: Buffer, name: string): string {
		for (const folder of names(bytes)) {
			const directory = join(this.directory, 'attachments', folder);
			// 一个目录里是同一份内容，只是文件名不同：看其中一个就知道这个目录是不是这份内容的。
			const existing = existsSync(directory) ? readdirSync(directory) : [];
			if (existing.length > 0 && !sameContent(join(directory, existing[0]!), bytes)) continue;
			const id = `attachments/${folder}/${name}`;
			const path = this.path(id)!;
			if (!existsSync(path)) {
				mkdirSync(directory, { recursive: true });
				writeFileSync(path, bytes);
			}
			return id;
		}
		throw new Error('资源文件名冲突');
	}

	/** 资源 ID 对应的本地文件路径；ID 不合法时返回 undefined。 */
	path(id: string): string | undefined {
		if (!IMAGE_ID.test(id) && !ATTACHMENT_ID.test(id)) return undefined;
		const path = join(this.directory, id);
		const inside = relative(this.directory, path);
		return inside && !inside.startsWith('..') && !inside.startsWith(sep) ? path : undefined;
	}

	/**
	 * 发请求前把输入里引用资源的图片换成图片内容；模型不能看图时换成一句说明。
	 * 找不到的资源也换成说明，不让请求失败。
	 */
	materialize(input: readonly object[], vision: boolean, images?: IImageStats, requireImages = false, metadata?: ImageMetadata): object[] {
		// 仅在构造这一次输入时共享读取和编码结果；统计仍按每个出现位置累加。
		const urls = new Map<string, string | undefined>();
		const visit = (value: unknown): unknown => {
			if (Array.isArray(value)) return value.map(visit);
			if (!value || typeof value !== 'object') return value;
			const record = value as Record<string, unknown>;
			const url = record['image_url'];
			if (record['type'] === 'input_image' && typeof url === 'string') {
				let imageUrl = url;
				if (url.startsWith(RESOURCE_URL_PREFIX)) {
					if (!vision) return { type: 'input_text', text: IMAGE_OMITTED };
					const id = url.slice(RESOURCE_URL_PREFIX.length);
					if (!urls.has(id)) {
						const image = this.readImage(id);
						urls.set(id, image?.url);
						if (metadata) {
							const old = metadata.get(id), info = image?.info;
							if (images && (old?.revision !== info?.revision || old?.mime !== info?.mime
								|| old?.pixels?.width !== info?.pixels?.width || old?.pixels?.height !== info?.pixels?.height)) {
								(images.changed ??= new Set()).add(id);
							}
							metadata.set(id, info);
						}
					}
					const dataUrl = urls.get(id);
					if (!dataUrl) {
						if (requireImages) throw new Error('无法读取重试所需的图片资源');
						return { type: 'input_text', text: IMAGE_MISSING };
					}
					imageUrl = dataUrl;
				}
				if (images) {
					images.count++;
					if (imageUrl.startsWith('data:')) {
						const delimiter = imageUrl.indexOf(',');
						if (delimiter >= 0 && imageUrl.slice(0, delimiter).toLowerCase().endsWith(';base64')) images.base64Bytes += imageUrl.length - delimiter - 1;
					}
				}
				if (imageUrl !== url) return { ...record, image_url: imageUrl };
			}
			return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, visit(item)]));
		};
		return input.map(item => visit(item) as object);
	}

	private readImage(id: string) {
		const path = this.path(id);
		if (!path) return;
		try {
			const fd = openSync(path, 'r');
			try {
				const stat = fstatSync(fd);
				const bytes = readFileSync(fd);
				const info = imageInfo(bytes, bytes.length, stat);
				if (info) return { info, url: `data:${info.mime};base64,${bytes.toString('base64')}` };
			} finally {
				closeSync(fd);
			}
		} catch {
			return undefined;
		}
	}

	/**
	 * 预览用：和 materialize 同一套判定，但不读全文件、不产生 base64，只写成占位。
	 * 只有资源引用按模型能不能看图处理（materialize 也一样）：别的 input_image 真实请求原样发出去，这里也原样留着，
	 * 只把图片内容本身抹成占位。预览要回答的是「哪些图会发出去、多大」，不需要把图片读出来再抹掉：
	 * 图多时省下的是整个文件的读取和 base64 编码。vision 未知（模型配置不可用）时写成资源 ID，不替成员猜。
	 *
	 * 认格式要读文件：工具结果的图片是「<内容哈希>.<扩展名>」，类型就在名字里；但附件是「attachments/<内容哈希>/<原文件名>」，
	 * 文件名是用户给的、不能用来认格式（photo.txt 里装 PNG 是合法的）。所以先核对文件修订，必要时有界读取文件头。
	 */
	describe(input: readonly object[], vision?: boolean, forEstimate = false, metadata: ImageMetadata = new Map()): object[] {
		const visit = (value: unknown): unknown => {
			if (Array.isArray(value)) return value.map(visit);
			if (!value || typeof value !== 'object') return value;
			const record = value as Record<string, unknown>;
			const url = record['image_url'];
			if (record['type'] === 'input_image' && typeof url === 'string') {
				// 只有资源引用按模型能不能看图处理，和 materialize 一致；别的 input_image 真实请求原样发出去。
				if (url.startsWith(RESOURCE_URL_PREFIX)) {
					if (vision === false) return { type: 'input_text', text: IMAGE_OMITTED };
					const id = url.slice(RESOURCE_URL_PREFIX.length);
					if (vision === undefined) return { ...record, image_url: `[Image | ${id}]` };
					if (!metadata.has(id)) metadata.set(id, this.imageInfo(id));
					const info = metadata.get(id);
					if (!info) return { type: 'input_text', text: IMAGE_MISSING };
					if (!forEstimate) return { ...record, image_url: info.display };
					return { ...record, image_url: `${url}:${info.revision}`, [estimateSize]: info.pixels };
				}
				// 不是资源引用：外部链接原样留着，图片内容本身（data: URL）换成占位，不把 base64 带到页面上。
				if (!forEstimate && url.startsWith('data:')) return { ...record, image_url: dataPlaceholder(url) };
			}
			return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, visit(item)]));
		};
		return input.map(item => visit(item) as object);
	}

	private imageInfo(id: string): IImageInfo | undefined {
		const path = this.path(id);
		if (!path) return;
		try {
			const { size, mtimeMs, ctimeMs } = statSync(path);
			const revision = `${size}:${mtimeMs}:${ctimeMs}`;
			const cached = this.headers.get(id);
			if (cached?.revision === revision) return cached;
			const fd = openSync(path, 'r');
			let head = Buffer.alloc(Math.min(32, size));
			try {
				const n = readSync(fd, head, 0, head.length, 0);
				head = head.subarray(0, n);
				if (head[0] === 0xff && head[1] === 0xd8 && size > n && !imageSize(head)) {
					const extra = Buffer.alloc(Math.min(IMAGE_HEAD_LIMIT, size) - n);
					head = Buffer.concat([head, extra.subarray(0, readSync(fd, extra, 0, extra.length, n))]);
				}
			} finally {
				closeSync(fd);
			}
			const info = imageInfo(head, size, { mtimeMs, ctimeMs });
			if (!info) return;
			if (this.headers.size >= 256) this.headers.delete(this.headers.keys().next().value!);
			this.headers.set(id, info);
			return info;
		} catch {
			this.headers.delete(id);
			return undefined;
		}
	}
}

/** 图片内容本身（data: URL）的占位：按长度算个大概的大小，不解析内容。 */
function dataPlaceholder(url: string): string {
	const comma = url.indexOf(',');
	const bytes = comma < 0 ? 0 : Math.floor((url.length - comma - 1) * 3 / 4);
	const end = url.indexOf(';');
	const type = url.startsWith('data:') && end > 5 ? ` | ${url.slice(5, end)}` : '';
	return `[Image${type} | ${kiloBytes(bytes)}]`;
}

/** 文件大小写成 12.3 KB 这样。 */
function kiloBytes(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)} KB`;
}

/** 引用一张资源图片：和模型接口的图片输入同一个形状，image_url 是资源 ID，发请求前才换成图片内容。 */
export interface IInputImage {
	readonly type: 'input_image';
	readonly image_url: string;
	readonly detail: 'auto';
}

/**
 * 工具结果里的图片：source 写明来源（本地文件路径、PDF 路径加页码），run_tool_script 输出图片时用它说明是哪张；
 * path 是存这张图片的文件，成员要把图片当文件用（如作为附件发送）时用它。
 */
export interface IToolImage extends IInputImage {
	readonly source: string;
	readonly path: string;
}

/** 上下文里引用一张资源图片。 */
export function resourceImage(id: string): IInputImage {
	return { type: 'input_image', image_url: `${RESOURCE_URL_PREFIX}${id}`, detail: 'auto' };
}

/** 引用资源图片时给出资源 ID；不是资源图片的引用（包括外部链接和 data: 地址）时返回 undefined。 */
export function imageResourceId(value: unknown): string | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const { type, image_url: url } = value as Record<string, unknown>;
	if (type !== 'input_image' || typeof url !== 'string' || !url.startsWith(RESOURCE_URL_PREFIX)) return undefined;
	const id = url.slice(RESOURCE_URL_PREFIX.length);
	return IMAGE_ID.test(id) ? id : undefined;
}

/** 按内容算出的名字，从 8 位起每次多一位：前面的被别的内容占了时用下一个。 */
function* names(bytes: Buffer): Generator<string> {
	const digest = createHash('sha256').update(bytes).digest();
	let full = '';
	let value = 0;
	let bits = 0;
	for (const byte of digest) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			full += ID_ALPHABET[(value >>> bits) & 31];
		}
		value &= (1 << bits) - 1;
	}
	for (let length = NAME_LENGTH; length <= full.length; length++) yield full.slice(0, length);
}

/** 文件的内容和 bytes 一样。读不了时算不一样。 */
function sameContent(path: string, bytes: Buffer): boolean {
	try {
		return statSync(path).size === bytes.length && readFileSync(path).equals(bytes);
	} catch {
		return false;
	}
}
