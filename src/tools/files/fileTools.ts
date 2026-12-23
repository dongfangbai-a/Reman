import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, relative } from 'node:path';
import { parseDefinition } from '../../members/definition.ts';
import { invalid } from '../../common/errors.ts';
import { contains, isInside, resolveToolPath } from '../paths.ts';
import type { IMember } from '../../members/members.ts';
import type { DataProtection } from '../protection.ts';
import type { IBuiltinToolGroup, ITool, IToolContext } from '../tools.ts';
import { formatWarning } from './formatCheck.ts';

/** 写文件和改文件在设置里是一项，成员文件的 tools 里写这个名字。 */
export const FILES_GROUP = 'files';

const PATH_HINT = 'The path may be relative to the working directory, or absolute.';

/** 一处替换。 */
interface IEdit {
	readonly oldText: string;
	readonly newText: string;
	readonly replaceAll: boolean;
}

/**
 * 写文件和改文件：内容和原文都原样放在参数里，不用 diff 的前缀格式。每次调用一个文件，读当前内容、改、写回，同步执行，中间不让出：
 * 运行时只有一个进程，不同成员对同一个文件的修改一个接一个，后到的在前一次改完的内容上找原文。
 */
/** 审批理由里要写成员现在实际生效的工作目录：按文件夹名（成员名）查。 */
export interface IMemberLookup {
	findByName(name: string): IMember | undefined;
}

export function createFileTools(protection: DataProtection, members: IMemberLookup): IBuiltinToolGroup {
	const shared = {
		group: FILES_GROUP,
		defaultPolicy: 'auto',
		autoPolicy: { label: '工作目录外须审批', description: '仅修改工作目录中的文件时直接执行，修改工作目录以外的文件须审批' },
		needsApproval: async (context: IToolContext, args: Record<string, unknown>) => {
			const path = targetPath(context, args);
			return await isInside(context.workingDirectory, path) ? undefined : `工作目录以外：${path}`;
		},
		protectedReasons: async (context: IToolContext, args: Record<string, unknown>) => {
			const path = targetPath(context, args);
			const touch = await protection.touch(path);
			const reasons = touch ? [touch.reason] : [];
			// 只有运行时的 member.json 需要看写入后的内容；其他文件不必先读一遍再等审批。
			if (await protection.isMemberDefinition(path)) {
				const content = nextContent(path, args);
				if (content !== undefined) {
					const workingDirectory = workingDirectoryReason(path, content, members.findByName(basename(dirname(path))));
					if (workingDirectory) reasons.push(workingDirectory);
				}
			}
			return [...new Set(reasons)];
		},
	} as const;

	const writeFile: ITool<string> = {
		...shared,
		name: 'write_file',
		label: '写入文件',
		description: `Create a text file, or replace the whole content of an existing file. The content is written as is; missing parent folders are created automatically, so do not create them first. When the file already exists it is replaced only if overwrite is true. ${PATH_HINT}`,
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'File path' },
				content: { type: 'string', description: 'The whole content of the file' },
				overwrite: { type: 'boolean', description: 'When true, replace an existing file' },
			},
			required: ['path', 'content'],
			additionalProperties: false,
		},
		execute(context, args) {
			const path = targetPath(context, args);
			const content = args['content'];
			if (typeof content !== 'string') throw invalid('content must be a string');
			if (args['overwrite'] !== undefined && typeof args['overwrite'] !== 'boolean') throw invalid('overwrite must be true or false');
			const shown = display(context.workingDirectory, path);
			if (!existsSync(path)) {
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, content, { flag: 'wx' });
				const lines = lineCount(content);
				return `Created ${shown}, ${lines} line${lines === 1 ? '' : 's'}${formatWarning(path, content)}`;
			}
			if (args['overwrite'] !== true) throw invalid(`The file already exists: ${shown}. To replace it entirely, set overwrite to true`);
			const original = readText(path);
			const written = bomOf(original) + (usesCrlf(original) ? content.replace(/\r?\n/g, '\r\n') : content);
			writeFileSync(path, written);
			return `Overwrote ${shown}. Line count changed from ${lineCount(original)} to ${lineCount(content)}${formatWarning(path, written)}`;
		},
	};

	const editFile: ITool<string> = {
		...shared,
		name: 'edit_file',
		label: '修改文件',
		/*
		修改文本文件，一次可以替换多处原文。每处原文都必须与文件内容完全一致且只出现一次。重复时请多带几行上下文，或用 replace_all 替换全部匹配。
		按顺序应用替换，每次在上次替换后的内容中查找。任何一处失败都不修改文件。可以使用工作目录下的相对路径或绝对路径。
		**/
		description: [
			'Edit a text file by replacing one or more passages in a single call.',
			'Each original passage must match the file exactly and occur only once. Include more surrounding lines to make it unique, or set replace_all to replace every occurrence.',
			'Edits apply in order. Each edit searches the result of the previous edit. If any edit fails, the file stays unchanged.',
			PATH_HINT,
		].join(' '),
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: 'File path' },
				edits: {
					type: 'array',
					minItems: 1,
					description: 'The places to edit',
					items: {
						type: 'object',
						properties: {
							old_text: { type: 'string', description: 'The original text to replace' },
							new_text: { type: 'string', description: 'The new text; empty to delete' },
							replace_all: { type: 'boolean', description: 'When true, replace every match' },
						},
						required: ['old_text', 'new_text'],
						additionalProperties: false,
					},
				},
			},
			required: ['path', 'edits'],
			additionalProperties: false,
		},
		execute(context, args) {
			const path = targetPath(context, args);
			const edits = parseEdits(args['edits']);
			const shown = display(context.workingDirectory, path);
			if (!existsSync(path)) throw invalid(`File does not exist: ${shown}. Use write_file to create a new file`);
			const original = readText(path);
			const bom = bomOf(original);
			const { text, count } = applyEdits(original.slice(bom.length), edits, usesCrlf(original) ? '\r\n' : '\n');
			writeFileSync(path, bom + text);
			return `Edited ${shown}, ${count} ${count === 1 ? 'place' : 'places'}${formatWarning(path, text)}`;
		},
	};

	return { name: FILES_GROUP, label: '修改文件', description: 'Create, replace and edit text files', tools: [writeFile, editFile] };
}

function targetPath(context: IToolContext, args: Record<string, unknown>): string {
	const path = args['path'];
	if (typeof path !== 'string') throw invalid('path must be a string');
	return resolveToolPath(context.workingDirectory, path);
}

/** 这次写入后的完整内容；edit_file 按当前文件试改一次，改不了就交给执行时报错。 */
function nextContent(path: string, args: Record<string, unknown>): string | undefined {
	if (typeof args['content'] === 'string') return args['content'];
	if (!existsSync(path)) return undefined;
	try {
		const original = readText(path);
		const bom = bomOf(original);
		const edits = parseEdits(args['edits']);
		return bom + applyEdits(original.slice(bom.length), edits, usesCrlf(original) ? '\r\n' : '\n').text;
	} catch {
		return undefined;
	}
}

/**
 * member.json 里显式改了工作目录时，在审批理由里写出旧值和新值和权限后果；要写入运行时再拒绝的坏配置不在这里报。
 * 旧值取成员现在实际生效的那个（member.workingDirectory），不取文件里的：成员文件省略这一项时保持库里的现有值，
 * 所以「文件里没写、库里是 A」很常见，写 B 时理由要说清是从 A 改过来的；两者相同就不推理由（那是一次空操作）。
 */
function workingDirectoryReason(path: string, content: string, member: IMember | undefined): string | undefined {
	const next = parseDefinition(content.replace(/^\uFEFF/, ''));
	if (next.issues || next.definition?.workingDirectory === undefined) return undefined;
	const value = next.definition.workingDirectory;
	const previous = member?.workingDirectory ?? null;
	if (previous === value) return undefined;
	const folder = basename(dirname(path));
	const label = (directory: string | null) => directory === null ? '默认目录' : directory;
	const consequence = '批准后该目录下的普通文件写入不再逐次审批；若覆盖运行时数据，沙箱会失效';
	return `把成员文件夹「${folder}」的工作目录从「${label(previous)}」改为「${label(value)}」；${consequence}`;
}

function parseEdits(value: unknown): IEdit[] {
	if (!Array.isArray(value) || value.length === 0) throw invalid('edits must be a non-empty array');
	return value.map((item, index) => {
		const where = value.length > 1 ? `Place ${index + 1}: ` : '';
		const record = typeof item === 'object' && item !== null ? item as Record<string, unknown> : {};
		const { old_text: oldText, new_text: newText, replace_all: replaceAll } = record;
		if (typeof oldText !== 'string' || !oldText) throw invalid(`${where}old_text must be a non-empty string`);
		if (typeof newText !== 'string') throw invalid(`${where}new_text must be a string`);
		if (replaceAll !== undefined && typeof replaceAll !== 'boolean') throw invalid(`${where}replace_all must be true or false`);
		return { oldText: oldText.replace(/\r\n/g, '\n'), newText: newText.replace(/\r\n/g, '\n'), replaceAll: replaceAll === true };
	});
}

/**
 * 按顺序替换，返回新内容和一共替换了几处。有一处不行就报错，什么都不改。
 * 原文和新文的换行换成文件用的 eol 再找、再写；文件里换行混用时，用别的换行的行只在宽松查找时找得到，其他行原样不动。
 */
function applyEdits(text: string, edits: readonly IEdit[], eol: string): { text: string; count: number } {
	let current = text;
	let count = 0;
	edits.forEach((edit, index) => {
		const where = edits.length > 1 ? `Place ${index + 1}: ` : '';
		let ranges = exactRanges(current, edit.oldText.replace(/\n/g, eol));
		if (ranges.length === 0) ranges = looseRanges(current, edit.oldText);
		if (ranges.length === 0) throw invalid(`${where}the original text was not found in the file`);
		if (ranges.length > 1 && !edit.replaceAll) {
			throw invalid(`${where}the original text appears ${ranges.length} times in the file. Include more surrounding lines to make it unique, or set replace_all to replace every occurrence`);
		}
		const newText = edit.newText.replace(/\n/g, eol);
		for (const [start, end] of ranges.reverse()) current = current.slice(0, start) + newText + current.slice(end);
		count += ranges.length;
	});
	return { text: current, count };
}

function exactRanges(text: string, search: string): [number, number][] {
	const ranges: [number, number][] = [];
	for (let index = text.indexOf(search); index >= 0; index = text.indexOf(search, index + search.length)) ranges.push([index, index + search.length]);
	return ranges;
}

/** 忽略每行行尾的空格和制表符再找，换行是 LF 还是 CRLF 都行：行尾空白在命令的输出里看不出来，照着输出抄的原文常常少了它。 */
function looseRanges(text: string, search: string): [number, number][] {
	if (!search.includes('\n')) return [];
	const lines = search.split('\n');
	const pattern = lines.map((line, index) => escapeRegExp(index < lines.length - 1 ? line.replace(/[ \t]+$/, '') : line)).join('[ \\t]*\\r?\\n');
	return [...text.matchAll(new RegExp(pattern, 'g'))].map(match => [match.index, match.index + match[0].length]);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readText(path: string): string {
	if (!statSync(path).isFile()) throw invalid('Not a file');
	const content = readFileSync(path);
	if (content.includes(0)) throw invalid('This file is binary; only text files can be written or edited');
	return content.toString('utf8');
}

/** 文件开头的 BOM，写回时保留；没有时是空字符串。 */
function bomOf(text: string): string {
	return text.charCodeAt(0) === 0xFEFF ? text[0]! : '';
}

/** 按第一个换行判断文件用不用 CRLF。 */
function usesCrlf(text: string): boolean {
	const index = text.indexOf('\n');
	return index > 0 && text[index - 1] === '\r';
}

function lineCount(text: string): number {
	if (!text) return 0;
	return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

function display(workingDirectory: string, path: string): string {
	return contains(workingDirectory, path) ? relative(workingDirectory, path) || '.' : path;
}
