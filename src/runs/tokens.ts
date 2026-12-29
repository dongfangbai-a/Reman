import { estimateSize, IMAGE_HEAD_LIMIT, imageSize, type IImageSize } from '../resources/imageSize.ts';
import { hash } from 'node:crypto';

export function fingerprint(value: unknown): string {
	return hash('sha256', JSON.stringify(value), 'base64url');
}

/** 仅估算会回放的内容，不把传输字段、二次转义和数据 URL 的长度当作正文。 */
export const ESTIMATE_VERSION = 3;
/** 每条消息或工具项的角色、分隔等小额开销。与文本分片数量、供应商无关。 */
const ITEM_OVERHEAD = 4;
const IMAGE_PATCH_SIZE = 32;
const IMAGE_UNKNOWN_TOKENS = 1944;

export function estimateTokens(items: readonly object[]): number {
	return items.reduce((sum, item) => sum + estimateItemTokens(item), 0);
}

/** 思考和其余内容仅用于拆分统计，不是校准下限。 */
export function estimateSplit(items: readonly object[]): { readonly other: number; readonly thinking: number } {
	let other = 0;
	let thinking = 0;
	for (const item of items) {
		const tokens = estimateItemTokens(item);
		if ((item as Record<string, unknown>)['type'] === 'reasoning') thinking += tokens;
		else other += tokens;
	}
	return { other, thinking };
}

/**
 * 一个单元的输入估算成的几份。other + thinking 是这个单元的估算（和 estimateTokens 一样）；
 * 其余几份是按部分分的：收到的内容、摘要和说明整个单元归一类，请求单元里工具调用和结果是 toolCalls，
 * 别的（思考、文字、别的模型补的说明）是 outputs，只有编号的那条用户消息不归任何一类
 * （用量的总数由各部分按比例分摊，编号消息算在 other 里）。
 */
export interface IUnitTokens {
	readonly digest: string;
	readonly output?: { readonly digest: string; readonly raw: number };
	readonly images: boolean;
	/** 不是思考的部分：编号消息、正文、工具调用和结果、输出的文字。 */
	readonly other: number;
	/** 思考项，包括别的模型补的明文思考说明。 */
	readonly thinking: number;
	readonly incoming: number;
	readonly summaries: number;
	readonly toolCalls: number;
	readonly outputs: number;
}

/** 一个单元的输入估算成几份（见 IUnitTokens）。numbered：请求单元最前面有只有编号的用户消息。 */
export function unitTokens(
	kind: 'incoming' | 'request' | 'summary' | 'omission', numbered: boolean, input: readonly object[], images = false,
	previous?: { readonly kind: string; readonly number: number | null; readonly tokens: IUnitTokens },
): IUnitTokens {
	// 每次都核对实际回放的完整单元。图片尺寸等元数据不全在 JSON 中，两边任一含图都必须重算。
	const digest = fingerprint(input);
	if (!images && previous?.kind === kind && (previous.number !== null) === numbered
		&& !previous.tokens.images && previous.tokens.digest === digest) return previous.tokens;

	const tokens = { other: 0, thinking: 0, incoming: 0, summaries: 0, toolCalls: 0, outputs: 0 };
	const replay: object[] = [];
	let raw = 0;
	input.forEach((item, index) => {
		const value = estimateItemTokens(item);
		const type = (item as Record<string, unknown>)['type'];
		if (type === 'reasoning') tokens.thinking += value;
		else tokens.other += value;
		if (kind === 'incoming') tokens.incoming += value;
		else if (kind === 'summary' || kind === 'omission') tokens.summaries += value;
		else if (!(numbered && index === 0)) {
			if (type !== 'function_call_output') { replay.push(item); raw += value; }
			if (type === 'function_call' || type === 'function_call_output') tokens.toolCalls += value;
			else tokens.outputs += value;
		}
	});
	// replay 只会从 input 按序剔除编号和工具结果。没有剔除项时，整组指纹就是输出指纹。
	const output = replay.length ? { digest: replay.length === input.length ? digest : fingerprint(replay), raw } : undefined;
	return { ...tokens, digest, images, output };
}

const bytes = (value: unknown) => typeof value === 'string' ? Buffer.byteLength(value) : 0;
const serializedBytes = (value: unknown) => bytes(JSON.stringify(value));

/** 同一项的文字先合计，再向上取整。未知片段（包括文件）不凭字符特征猜格式。 */
function contentTokens(parts: unknown, size = 0): number {
	let images = 0;
	for (const part of Array.isArray(parts) ? parts : [parts]) {
		if (typeof part === 'string') size += bytes(part);
		else if (part?.type === 'input_image' && typeof part.image_url === 'string') images += imageTokens(part.image_url, part[estimateSize]);
		else if (['input_text', 'output_text', 'summary_text', 'reasoning_text'].includes(part?.type) && typeof part.text === 'string') size += bytes(part.text);
		else if (part?.type === 'refusal' && typeof part.refusal === 'string') size += bytes(part.refusal);
		else size += serializedBytes(part);
	}
	return Math.ceil(size / 4) + images;
}

export function estimateItemTokens(item: object): number {
	const v = item as Record<string, unknown>;
	switch (v.type) {
		case 'message': return ITEM_OVERHEAD + contentTokens(v.content);
		case 'function_call_output': return ITEM_OVERHEAD + contentTokens(v.output);
		case 'function_call':
			return ITEM_OVERHEAD + Math.ceil((bytes(v.name) + bytes(v.namespace) + (typeof v.arguments === 'string' ? bytes(v.arguments) : serializedBytes(v.arguments))) / 4);
		case 'function':
			return ITEM_OVERHEAD + Math.ceil((bytes(v.name) + bytes(v.description) + serializedBytes(v.parameters)) / 4);
		case 'reasoning': {
			if (bytes(v.encrypted_content)) return Math.ceil(bytes(v.encrypted_content) / 8);
			return contentTokens([v.summary, v.content].flatMap(value => value ?? []));
		}
		default: return contentTokens(item);
	}
}

function imageTokens(url: string, size?: IImageSize): number {
	if (!size && url.startsWith('data:image/')) {
		const start = url.indexOf(',') + 1;
		if (start > 0 && url.slice(0, start).endsWith(';base64,')) {
			size = imageSize(Buffer.from(url.slice(start, start + IMAGE_HEAD_LIMIT / 3 * 4), 'base64'));
		}
	}
	const patches = size && Math.ceil(size.width / IMAGE_PATCH_SIZE) * Math.ceil(size.height / IMAGE_PATCH_SIZE);
	return patches && Number.isSafeInteger(patches) ? patches : IMAGE_UNKNOWN_TOKENS;
}
