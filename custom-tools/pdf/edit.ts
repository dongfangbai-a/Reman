// PDF 页面编辑：所有修改都在临时目录完成，校验通过后再发布，失败恢复旧目标。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep, basename } from 'node:path';
import { PDFArray, PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFName, PDFOptionList, PDFRadioGroup, PDFSignature, PDFStream, PDFTextField, StandardFonts, degrees, rgb, type PDFFont } from 'pdf-lib';
import { resolveToolPath as resolveToolPathFrom } from '../../src/tools/paths.ts';
import fontkit from '@pdf-lib/fontkit';
import { fail, readInput, reply } from './lib/common.ts';

const MAX_BYTES = 50 * 1024 * 1024;
const PREFERRED_FONTS = [
	'msyh.ttf', 'simhei.ttf', 'deng.ttf', 'dengb.ttf', 'dengl.ttf', 'notosanssc-vf.ttf',
	'simkai.ttf', 'simfang.ttf', 'simsunb.ttf', 'simsun.ttf', 'msjh.ttf', 'stxihei.ttf', 'stkaiti.ttf', 'stsong.ttf', 'stfangso.ttf',
];
const OPERATIONS = ['merge', 'split', 'extract', 'rotate', 'watermark', 'stamp_image', 'set_metadata', 'fill_form', 'list_fields'] as const;
type Operation = typeof OPERATIONS[number];
type EditOperation = Exclude<Operation, 'list_fields'>;
interface IArtifact { kind: string; path: string; name: string; bytes: number; sha256: string }
interface IFieldInfo { readonly name: string; readonly type: string; readonly value?: string | boolean | readonly string[] | null; readonly options?: readonly string[] }

try {
	const input = await readInput<Record<string, unknown>>();
	const args = input.arguments;
	const operation = args['operation'] as Operation;
	if (!OPERATIONS.includes(operation)) throw new Error(`operation 必须是 ${OPERATIONS.join('、')}`);
	const inputPaths = paths(args['input_paths'], input.workingDirectory, 1, 20);
	const options = object(args['options']);
	const overwrite = args['overwrite'] ?? false;
	if (typeof overwrite !== 'boolean') throw new Error('overwrite 必须是 true 或 false');
	if (operation === 'list_fields') {
		if (inputPaths.length !== 1) throw new Error('list_fields 需要恰好 1 个输入 PDF');
		const source = await load(readPdfFile(inputPaths[0]!));
		const fields = describeFields(source);
		reply(fieldsText(fields), { ok: true, operation, inputCount: 1, pageCount: source.getPageCount(), fieldCount: fields.length, fields, warnings: [] });
	} else {
		const outputPath = resolveToolPath(input.workingDirectory, text(args['output_path'], 'output_path 不能为空'));
		if (!input.temporaryDirectory) throw new Error('pdf_edit 需要临时目录');
		const temporaryRoot = resolve(input.temporaryDirectory).replace(/[\\/]$/u, '');
		const toolRoot = resolve(input.toolDirectory).replace(/[\\/]$/u, '');
		const inDirectory = (root: string) => outputPath.toLowerCase() === root.toLowerCase() || outputPath.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`);
		if (inDirectory(temporaryRoot)) throw new Error('output_path 不能位于本次临时目录');
		if (inDirectory(toolRoot)) throw new Error('output_path 不能位于工具实现目录');
		const sources = inputPaths.map(readPdfFile);
		if (inputPaths.some(path => samePath(path, outputPath))) throw new Error('output_path 不得与输入相同');
		// 暂存文件必须和输出在同一卷，最后一步才能用重命名发布；只清理本次创建的目录。
		mkdirSync(dirname(outputPath), { recursive: true });
		const staging = mkdtempSync(join(dirname(outputPath), '.reman-pdf-'));
		try {
			const result = await edit(operation, sources, options, input.workingDirectory, staging);
			const artifacts = publish(operation, outputPath, staging, overwrite);
			const content = artifacts.map(item => item.path).join('\n');
			reply(`PDF ${operation} 完成。\n输出：${content}\n页数：${result.pageCount}${result.warnings.length ? `\n警告：${result.warnings.join('；')}` : ''}`, {
				ok: true, operation, inputCount: inputPaths.length, pageCount: result.pageCount, outputCount: artifacts.length,
				...result.fieldsFilled !== undefined && { fieldsFilled: result.fieldsFilled },
				...result.flattened !== undefined && { flattened: result.flattened },
				outputs: artifacts, warnings: result.warnings, details: result.details,
			});
		} finally {
			try { rmSync(staging, { recursive: true, force: true }); } catch { /* 发布成功后清理失败，保留临时目录不影响结果 */ }
		}
	}
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}

interface IEditResult { pageCount: number; fieldsFilled?: number; flattened?: boolean; details: Record<string, unknown>; warnings: string[] }

function readPdfFile(path: string): Buffer {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat?.isFile()) throw new Error(`输入文件不存在：${path}`);
	if (stat.size > MAX_BYTES) throw new Error(`输入文件超过 50 MiB：${path}`);
	const bytes = readFileSync(path);
	if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error(`不是 PDF 文件：${path}`);
	return bytes;
}

function describeFields(document: PDFDocument): IFieldInfo[] {
	return document.getForm().getFields().map(field => {
		const name = field.getName();
		if (field instanceof PDFTextField) return { name, type: 'text', value: field.getText() ?? null };
		if (field instanceof PDFCheckBox) return { name, type: 'checkbox', value: field.isChecked() };
		if (field instanceof PDFRadioGroup) return { name, type: 'radio', value: field.getSelected() ?? null, options: field.getOptions() };
		if (field instanceof PDFDropdown) return { name, type: 'dropdown', value: field.getSelected(), options: field.getOptions() };
		if (field instanceof PDFOptionList) return { name, type: 'option_list', value: field.getSelected(), options: field.getOptions() };
		if (field instanceof PDFSignature) return { name, type: 'signature', value: null };
		return { name, type: 'unknown', value: null };
	});
}

function fieldsText(fields: readonly IFieldInfo[]): string {
	if (fields.length === 0) return '没有表单字段。';
	const lines = fields.map(field => {
		const parts = [field.type];
		if (field.options?.length) parts.push(`可选项：${field.options.join('、')}`);
		if (field.value !== undefined && field.value !== null) parts.push(`当前值：${JSON.stringify(field.value)}`);
		return `- ${field.name}（${parts.join('；')}）`;
	});
	return `表单字段（${fields.length} 个）：\n${lines.join('\n')}`;
}

async function edit(operation: EditOperation, sources: readonly Buffer[], options: Record<string, unknown>, workingDirectory: string, staging: string): Promise<IEditResult> {
	const warnings: string[] = [];
	if (operation === 'merge') {
		if (sources.length < 2) throw new Error('merge 至少需要 2 个输入 PDF');
		const output = await PDFDocument.create();
		for (const bytes of sources) {
			const source = await load(bytes);
			if (source.getForm().getFields().length > 0) warnings.push('合并不保证保留文档级表单字段关联');
			if (hasUnsupportedActiveContent(source)) throw new Error('PDF 含 JavaScript、Launch action、附件或富媒体，拒绝处理');
			const pages = await output.copyPages(source, source.getPageIndices());
			pages.forEach(page => output.addPage(page));
		}
		const bytes = await verify(output);
		writeFileSync(join(staging, 'merged.pdf'), bytes);
		return { pageCount: output.getPageCount(), details: {}, warnings };
	}
	const source = await load(sources[0]!);
	if (hasUnsupportedActiveContent(source)) throw new Error('PDF 含 JavaScript、Launch action、附件或富媒体，拒绝处理');
	if (source.isEncrypted) throw new Error('加密 PDF 暂不支持');
	let pageCount = source.getPageCount();
	let fieldsFilled: number | undefined;
	let flattened: boolean | undefined;
	if (operation === 'split' || operation === 'extract') {
		if (operation === 'extract') {
			const indices = parsePages(text(options['pages'], 'extract 需要 options.pages'), pageCount);
			const extracted = await PDFDocument.create();
			if (source.getForm().getFields().length > 0) warnings.push('提取页面不保证保留文档级表单字段关联');
			for (const index of indices) {
				const [page] = await extracted.copyPages(source, [index]);
				extracted.addPage(page);
			}
			const bytes = await verify(extracted);
			writeFileSync(join(staging, 'output.pdf'), bytes);
			return { pageCount: extracted.getPageCount(), fieldsFilled, flattened, details: { sourcePageCount: pageCount, extractedPages: indices.map(index => index + 1) }, warnings };
		}
		if (source.getForm().getFields().length > 0) warnings.push('逐页拆分不保证保留文档级表单字段关联');
		for (const index of source.getPageIndices()) {
			const one = await PDFDocument.create();
			const [page] = await one.copyPages(source, [index]);
			one.addPage(page);
			writeFileSync(join(staging, `paginated-${String(index + 1).padStart(3, '0')}.pdf`), await one.save());
		}
		return { pageCount, fieldsFilled, flattened, details: { pageCount }, warnings };
	}
	if (operation === 'rotate') {
		const angle = options['degrees'];
		if (angle !== 90 && angle !== 180 && angle !== 270) throw new Error('rotate 需要 options.degrees 为 90、180 或 270');
		for (const index of parsePages(options['pages'] === undefined ? undefined : text(options['pages'], 'pages 格式有误'), pageCount)) {
			const page = source.getPage(index);
			page.setRotation(degrees((page.getRotation().angle + angle) % 360));
		}
	} else if (operation === 'watermark') {
		const value = text(options['text'], 'watermark 需要 options.text');
		const font = await watermarkFont(source, value);
		const opacity = numberOption(options, 'opacity', 0.2, 0, 1);
		const size = numberOption(options, 'fontSize', 36, 1, 144);
		const color = colorOption(options['color']);
		for (const index of parsePages(options['pages'] === undefined ? undefined : text(options['pages'], 'pages 格式有误'), pageCount)) {
			const page = source.getPage(index);
			const { width, height } = page.getSize();
			page.drawText(value, { x: Math.max(0, (width - font.widthOfTextAtSize(value, size)) / 2), y: height / 2, size, font, color, opacity, rotate: degrees(35) });
		}
	} else if (operation === 'stamp_image') {
		const imagePath = resolveToolPath(workingDirectory, text(options['imagePath'], 'stamp_image 需要 options.imagePath'));
		const stat = statSync(imagePath, { throwIfNoEntry: false });
		if (!stat?.isFile()) throw new Error(`图片文件不存在：${imagePath}`);
		if (stat.size > MAX_BYTES) throw new Error('图片超过 50 MiB');
		const bytes = readFileSync(imagePath);
		const image = bytes[0] === 0x89 ? await source.embedPng(bytes) : bytes[0] === 0xff && bytes[1] === 0xd8 ? await source.embedJpg(bytes) : undefined;
		if (!image) throw new Error('图片章只支持 PNG 和 JPEG');
		const width = numberOption(options, 'width', 120, 1, 10000);
		const height = width * image.height / image.width;
		for (const index of parsePages(options['pages'] === undefined ? undefined : text(options['pages'], 'pages 格式有误'), pageCount)) {
			const page = source.getPage(index);
			const x = numberOption(options, 'x', 0, -10000, 10000);
			const y = numberOption(options, 'y', 0, -10000, 10000);
			if (x < 0 || y < 0 || x + width > page.getWidth() || y + height > page.getHeight()) throw new Error('图片章超出页面');
			page.drawImage(image, { x, y, width, height });
		}
	} else if (operation === 'set_metadata') {
		for (const key of ['title', 'author', 'subject'] as const) {
			if (options[key] === undefined) continue;
			if (typeof options[key] !== 'string') throw new Error(`${key} 必须是字符串`);
			if (key === 'title') source.setTitle(options[key] as string);
			if (key === 'author') source.setAuthor(options[key] as string);
			if (key === 'subject') source.setSubject(options[key] as string);
		}
		if (typeof options['keywords'] === 'string') source.setKeywords([options['keywords']]);
		else if (Array.isArray(options['keywords']) && options['keywords'].every(item => typeof item === 'string')) source.setKeywords(options['keywords'] as string[]);
		else if (options['keywords'] !== undefined) throw new Error('keywords 必须是字符串数组');
	} else if (operation === 'fill_form') {
		const fields = object(options['fields']);
		const form = source.getForm();
		const available = form.getFields();
		if (hasSignature(source)) throw new Error('含数字签名的表单暂不支持');
		for (const [name, value] of Object.entries(fields)) {
			const field = available.find(item => item.getName() === name);
			if (!field) throw new Error(`表单字段不存在：${name}`);
			if (field instanceof PDFTextField && typeof value === 'string') field.setText(value);
			else if (field instanceof PDFCheckBox && typeof value === 'boolean') value ? field.check() : field.uncheck();
			else if (field instanceof PDFRadioGroup && typeof value === 'string') { assertChoice(name, field, value); field.select(value); }
			else if (field instanceof PDFDropdown && typeof value === 'string') { assertChoice(name, field, value); field.select(value); }
			else if (field instanceof PDFOptionList && Array.isArray(value) && value.every(item => typeof item === 'string')) { assertChoice(name, field, value as string[]); field.select(value as string[]); }
			else throw new Error(`字段 ${name} 的类型或值不匹配`);
		}
		fieldsFilled = Object.keys(fields).length;
		const fieldValues = Object.values(fields).flatMap(value => typeof value === 'string'
			? [value]
			: Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
		const needsUnicodeFont = fieldValues.some(value => /[^\x00-\x7F]/u.test(value));
		const font = needsUnicodeFont ? await watermarkFont(source, fieldValues.join('')) : await source.embedFont(StandardFonts.Helvetica);
		form.updateFieldAppearances(font);
		const flatten = options['flatten'] ?? false;
		if (typeof flatten !== 'boolean') throw new Error('flatten 必须是 true 或 false');
		flattened = flatten;
		if (flattened) {
			form.flatten();
			warnings.push('表单已扁平化，字段不能再编辑');
		}
	}
	const bytes = await verify(source);
	writeFileSync(join(staging, 'output.pdf'), bytes);
	return { pageCount, fieldsFilled, flattened, details: {}, warnings };
}

async function load(bytes: Buffer): Promise<PDFDocument> {
	try {
		const document = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
		if (document.isEncrypted) throw new Error('加密 PDF 暂不支持');
		return document;
	} catch (error) {
		if (error instanceof Error && error.message === '加密 PDF 暂不支持') throw error;
		throw new Error('PDF 无法解析、已损坏或已加密');
	}
}

async function verify(document: PDFDocument): Promise<Uint8Array> {
	const bytes = await document.save({ useObjectStreams: true });
	const reopened = await PDFDocument.load(bytes, { ignoreEncryption: false });
	if (reopened.getPageCount() !== document.getPageCount()) throw new Error('产物校验失败：页数不一致');
	return bytes;
}

function hasUnsupportedActiveContent(document: PDFDocument): boolean {
	const blocked = new Set(['JavaScript', 'JS', 'Launch', 'RichMedia', 'XFA', 'Movie', 'Sound']);
	const visited = new Set<object>();
	const visit = (value: import('pdf-lib').PDFObject): boolean => {
		if (visited.has(value)) return false;
		visited.add(value);
		if (value instanceof PDFName) {
			const name = value.asString().replace(/^\//u, '');
			return blocked.has(name) || name === 'EmbeddedFiles' || name === 'Filespec' || name === 'Sig';
		}
		if (value instanceof PDFDict) {
			if (value.keys().some(key => key.asString() === 'EmbeddedFiles')) return true;
			if (value.lookupMaybe(PDFName.of('Type'), PDFName)?.asString().replace(/^\//u, '') === 'Filespec') return true;
			return value.values().some(visit);
		}
		if (value instanceof PDFArray) return value.asArray().some(visit);
		if (value instanceof PDFStream) return visit(value.dict);
		return false;
	};
	for (const [, object] of document.context.enumerateIndirectObjects()) {
		// catalog、页面树和资源都从根递归；间接对象本身可能是数组或字典。
		if (visit(object)) return true;
	}
	return false;
}

function hasSignature(document: PDFDocument): boolean {
	const form = document.getForm();
	return form.getFields().some(field => field instanceof PDFSignature);
}

function samePath(a: string, b: string): boolean {
	const normalize = (value: string) => resolve(value).replace(/\\/g, '/').replace(/\/$/u, '').toLowerCase();
	if (normalize(a) === normalize(b)) return true;
	try { return statSync(a).dev === statSync(b).dev && statSync(a).ino === statSync(b).ino; } catch { return false; }
}

/** 单选、下拉和多选列表的值必须来自字段的选项，否则阅读器里会显示为空。 */
function assertChoice(name: string, field: { getOptions(): string[] }, value: string | readonly string[]): void {
	const options = field.getOptions();
	const values = Array.isArray(value) ? value : [value];
	const invalid = values.find(item => !options.includes(item));
	if (invalid !== undefined) throw new Error(`字段 ${name} 的值不在可选项中：${invalid}（可选项：${options.join('、')}）`);
}

async function watermarkFont(document: PDFDocument, value: string): Promise<PDFFont> {
	if (/^[\x00-\x7F]*$/.test(value)) return await document.embedFont(StandardFonts.Helvetica);
	document.registerFontkit(fontkit);
	const codePoints = [...new Set([...value].map(char => char.codePointAt(0)!))];
	for (const path of [...fontCandidates(), ...legacyFontCandidates()]) {
		if (!existsSync(path)) continue;
		try {
			const bytes = readFileSync(path);
			if (/\.(ttf|otf)$/i.test(path)) {
				const parsed = fontkit.create(bytes) as { hasGlyphForCodePoint?: (codePoint: number) => boolean };
				if (typeof parsed.hasGlyphForCodePoint !== 'function' || !codePoints.every(codePoint => parsed.hasGlyphForCodePoint!(codePoint))) continue;
			}
			return await document.embedFont(bytes, { subset: true });
		} catch { /* 尝试下一个字体 */ }
	}
	throw new Error('需要可嵌入的中文字体（TTF 或 OTF）');
}

/** 系统字体目录：Windows 同时看系统字体和当前用户安装的字体。 */
function fontDirectories(): string[] {
	if (process.platform === 'win32') {
		const windows = process.env['WINDIR'] ?? process.env['SystemRoot'];
		const localAppData = process.env['LOCALAPPDATA'];
		return [
			...(windows ? [join(windows, 'Fonts')] : []),
			...(localAppData ? [join(localAppData, 'Microsoft', 'Windows', 'Fonts')] : []),
		];
	}
	if (process.platform === 'darwin') {
		return ['/System/Library/Fonts', '/Library/Fonts', ...(process.env['HOME'] ? [join(process.env['HOME'], 'Library', 'Fonts')] : [])];
	}
	return [
		'/usr/share/fonts', '/usr/local/share/fonts',
		...(process.env['HOME'] ? [join(process.env['HOME'], '.local', 'share', 'fonts'), join(process.env['HOME'], '.fonts')] : []),
	];
}

/** 优先使用认识的中文 TTF/OTF；其余字体也会尝试，但先检查字形覆盖。 */
function fontCandidates(): string[] {
	const files = new Set<string>();
	for (const directory of fontDirectories()) {
		try {
			for (const name of readdirSync(directory)) if (/\.(ttf|otf)$/i.test(name)) files.add(join(directory, name));
		} catch { /* 目录不存在或无权读取 */ }
	}
	const rank = (path: string) => {
		const index = PREFERRED_FONTS.indexOf(basename(path).toLowerCase());
		return index < 0 ? PREFERRED_FONTS.length : index;
	};
	return [...files].sort((a, b) => rank(a) - rank(b) || basename(a).localeCompare(basename(b)));
}

function legacyFontCandidates(): string[] {
	return [
		process.env['WINDIR'] ? join(process.env['WINDIR'], 'Fonts', 'msyh.ttc') : '',
		'/System/Library/Fonts/PingFang.ttc', '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
	].filter(Boolean);
}

function colorOption(value: unknown): ReturnType<typeof rgb> {
	if (value === undefined) return rgb(0.75, 0.75, 0.75);
	if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error('color 必须是 #RRGGBB');
	return rgb(parseInt(value.slice(1, 3), 16) / 255, parseInt(value.slice(3, 5), 16) / 255, parseInt(value.slice(5, 7), 16) / 255);
}

function parsePages(value: string | undefined, count: number): number[] {
	if (value === undefined) return Array.from({ length: count }, (_, index) => index);
	const indices = new Set<number>();
	for (const part of value.split(',')) {
		const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
		if (!match) throw new Error(`pages 格式有误：${value}`);
		const first = Number(match[1]);
		const last = Number(match[2] ?? match[1]);
		if (first < 1 || last < first || last > count) throw new Error(`页码超出范围：${part}`);
		for (let page = first; page <= last; page++) indices.add(page - 1);
	}
	return [...indices];
}

/** 多文件发布：先全部备份，任一失败就回滚，不留下本次调用生成的半成品。 */
function publish(operation: Operation, outputPath: string, staging: string, overwrite: boolean): IArtifact[] {
	const files = operation === 'split'
		? readdirSync(staging).filter(name => name.endsWith('.pdf')).sort().map(name => ({ name, path: join(staging, name) }))
		: [{ name: operation === 'merge' ? 'merged.pdf' : 'output.pdf', path: join(staging, operation === 'merge' ? 'merged.pdf' : 'output.pdf') }];
	if (files.length === 0) throw new Error('没有可发布的输出');
	if (operation !== 'split' && existsSync(outputPath) && !statSync(outputPath).isFile()) throw new Error('输出路径不是文件');
	if (operation === 'split' && existsSync(outputPath) && !statSync(outputPath).isDirectory()) throw new Error('split 的 output_path 必须是目录');
	const targetOf = (file: { name: string }) => operation === 'split' ? join(outputPath, file.name) : outputPath;
	const existing = files.map(targetOf).filter(path => existsSync(path));
	if (existing.length && !overwrite) throw new Error('输出已存在，未允许覆盖');
	mkdirSync(dirname(outputPath), { recursive: true });
	if (operation === 'split') mkdirSync(outputPath, { recursive: true });
	const backups = new Map<string, string>();
	const published: string[] = [];
	const movedAside: string[] = [];
	let committed = false;
	try {
		for (const path of existing) {
			if (!overwrite) throw new Error('输出已存在，未允许覆盖');
			const backup = join(staging, `backup-${backups.size}`);
			copyFileSync(path, backup);
			backups.set(path, backup);
			// 先移走旧目标，避免 Windows 上 rename 不能覆盖，也保证失败时能恢复原内容。
			renameSync(path, `${backup}.old`);
			movedAside.push(path);
		}
		for (const file of files) {
			const target = targetOf(file);
			renameSync(file.path, target);
			published.push(target);
		}
		committed = true;
	} catch (error) {
		for (const path of published) rmSync(path, { force: true });
		for (const [path, backup] of backups) copyFileSync(backup, path);
		throw error;
	} finally {
		if (committed) for (const path of movedAside) try { rmSync(`${backups.get(path)}.old`, { force: true }); } catch { /* 临时目录会由外层清理 */ }
	}
	return files.map(file => {
		const path = operation === 'split' ? join(outputPath, file.name) : outputPath;
		const bytes = readFileSync(path);
		return { kind: 'document', path, name: file.name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
	});
}

function resolveToolPath(base: string, value: string): string {
	return resolveToolPathFrom(base, value);
}
function text(value: unknown, message: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(message);
	return value.trim();
}
function paths(value: unknown, base: string, min: number, max: number): string[] {
	if (!Array.isArray(value) || value.length < min || value.length > max || !value.every(item => typeof item === 'string' && item.trim())) throw new Error(`input_paths 须为 ${min}–${max} 个路径`);
	return (value as string[]).map(path => resolveToolPath(base, path));
}
function object(value: unknown): Record<string, unknown> {
	if (value === undefined) return {};
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('options 必须是对象');
	return value as Record<string, unknown>;
}
function numberOption(options: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
	const value = options[key] ?? fallback;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`${key} 必须在 ${min} 到 ${max} 之间`);
	return value;
}
