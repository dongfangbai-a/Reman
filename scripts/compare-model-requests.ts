import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultDataDirectory } from '../src/dataDirectory.ts';
import { listAttempts, REQUEST_ARCHIVE_FORMAT } from '../src/models/requestArchive.ts';
import type { IBlockDigest, IRequestManifest } from '../src/models/requestManifest.ts';
import { isRecord } from '../src/common/json.ts';

/** 只报告位置，不把对话、哈希、缓存键、工具参数或图片打印到控制台。 */
function firstDifference(left: unknown, right: unknown, path: string): string | undefined {
	if (Object.is(left, right)) return;
	if (Array.isArray(left) && Array.isArray(right)) {
		for (let i = 0; i < Math.max(left.length, right.length); i++) {
			const found = firstDifference(left[i], right[i], `${path}[${i}]`);
			if (found) return found;
		}
		return;
	}
	if (isRecord(left) && isRecord(right)) {
		const keys = Object.keys(left), other = Object.keys(right);
		for (let i = 0; i < Math.max(keys.length, other.length); i++) {
			const key = keys[i] ?? other[i]!;
			// 自由命名的字段可能来自工具输入，限制终端可见字符和长度。
			const field = /^[a-zA-Z_][\w-]{0,47}$/.test(key) ? `.${key}` : `[字段 ${i}]`;
			if (keys[i] !== other[i]) return `${path}${field}（字段或顺序）`;
			const found = firstDifference(left[key], right[key], path + field);
			if (found) return found;
		}
		return;
	}
	if (typeof left === 'string' && typeof right === 'string') {
		let line = 1, col = 1;
		for (let i = 0; i < left.length && left[i] === right[i]; i++) {
			if (left[i] === '\n') { line++; col = 1; } else col++;
		}
		return `${path}（字符串第 ${line} 行，第 ${col} 列）`;
	}
	return path;
}

function prefix(a: readonly IBlockDigest[], b: readonly IBlockDigest[]): number {
	let count = 0;
	while (count < a.length && a[count]!.sha256 === b[count]?.sha256) count++;
	return count;
}

export function compare(a: IRequestManifest, b: IRequestManifest, left?: Record<string, unknown>, right?: Record<string, unknown>): string[] {
	const lines = [`请求体：${a.body.bytes} → ${b.body.bytes} 字节，${a.body.sha256 === b.body.sha256 ? '完全一致' : '不同'}`];
	const names = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
	const changes = [...names].flatMap(name => {
		if (a.fields[name]?.sha256 === b.fields[name]?.sha256) return [];
		const op = !Object.hasOwn(a.fields, name) ? '+' : !Object.hasOwn(b.fields, name) ? '-' : '~';
		return [op + name];
	});
	lines.push(`顶层字段变化：${changes.join('、') || '无'}`);
	const common = [...names].filter(k => Object.hasOwn(a.fields, k) && Object.hasOwn(b.fields, k));
	if (common.join() !== Object.keys(b.fields).filter(k => common.includes(k)).join()) lines.push('共同字段的排列顺序发生变化');
	for (const name of ['tools', 'input'] as const) {
		const x = a[name], y = b[name];
		const n = prefix(x, y);
		lines.push(`${name}：${x.length} → ${y.length} 项，连续相同前缀 ${n} 项`);
		if (n === x.length && n === y.length) continue;
		const path = `${name}[${n}]`;
		if (n === x.length) lines.push(`  从 ${path} 起追加 ${y.length - n} 项`);
		else if (n === y.length) lines.push(`  从 ${path} 起减少 ${x.length - n} 项`);
		else {
			const l = left?.[name], r = right?.[name];
			const diff = Array.isArray(l) && Array.isArray(r) ? firstDifference(l[n], r[n], path) : undefined;
			lines.push(`  首次差异：${diff ?? path}（${x[n]!.bytes} → ${y[n]!.bytes} 字节）`);
		}
	}
	return lines;
}

async function read(path: string, name: string) {
	return JSON.parse(await readFile(join(path, name), 'utf8'));
}

async function load(path: string) {
	const meta = await read(path, 'metadata.json');
	if (meta.format !== REQUEST_ARCHIVE_FORMAT) throw new Error('记录版本不支持');
	const manifest: IRequestManifest = await read(path, 'manifest.json');
	const { requestId, attempt, kind, status, usage, cacheDiagnostic } = meta;
	const label = `#${requestId}:${attempt} ${kind} ${status} · 输入 ${usage?.inputTokens ?? '未报告'} · 命中 ${usage?.cachedTokens ?? '未报告'}`;
	return { label: label + (cacheDiagnostic ? ` · ${cacheDiagnostic.type} ${cacheDiagnostic.reason ?? ''}` : ''), manifest, meta };
}

async function main() {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'data-dir': { type: 'string' }, member: { type: 'string' }, help: { type: 'boolean' } } });
	if (values.help || ![0, 2].includes(positionals.length)) {
		console.log('node scripts/compare-model-requests.ts [--data-dir 数据目录] [--member 成员ID] [旧请求ID:尝试 新请求ID:尝试]\n默认比较最近一次有记录的压缩首尝试与同成员此前最近的成功对话。指定请求 ID 时省略尝试号表示最后一次。');
		if (!values.help) process.exitCode = 1;
		return;
	}
	const root = join(resolve(values['data-dir'] ?? defaultDataDirectory()), 'debug', 'model-requests');
	const rows = (await listAttempts(root)).filter(row => !values.member || row.memberId === values.member);
	function byId(spec: string) {
		const match = /^([1-9]\d*)(?::([1-9]\d*))?$/.exec(spec);
		return match && rows.findLast(row => row.requestId === Number(match[1]) && (!match[2] || row.attempt === Number(match[2])));
	}
	let before, after;
	if (positionals.length) {
		before = byId(positionals[0]!);
		after = byId(positionals[1]!);
	} else {
		after = rows.findLast(row => row.kind === 'optimization' && row.attempt === 1);
		if (after) {
			const reference = (await read(after.path, 'metadata.json')).comparisonRequestId;
			for (const row of rows.toReversed()) {
				if (row.requestId >= after.requestId || row.memberId !== after.memberId) continue;
				if (reference !== undefined && row.requestId !== reference) continue;
				if (row.kind === 'optimization') break;
				const meta = await read(row.path, 'metadata.json');
				if (meta.status === 'completed') { before = row; break; }
			}
		}
	}
	if (!before || !after) throw new Error('找不到配对记录。请在压缩前先记录一次普通对话，或指定两个请求 ID。');
	const [a, b] = await Promise.all([load(before.path), load(after.path)]);
	const lines = [a.label, b.label];
	if (a.meta.memberId !== b.meta.memberId || a.meta.provider !== b.meta.provider || a.meta.model !== b.meta.model) lines.push('注意：成员、供应商或模型不同');
	if (b.meta.comparisonRequestId !== undefined) {
		lines.push(`上游比较参数对应本地请求 #${b.meta.comparisonRequestId}${a.meta.requestId === b.meta.comparisonRequestId ? '' : '（不是本次选中的左侧请求）'}`);
	} else if (!positionals.length) lines.push('无明确的比较参数关联，按已记录的成功对话配对，请核对请求号。');
	const full = a.meta.mode === 'full' && b.meta.mode === 'full';
	if (!full) lines.push('至少一侧为摘要模式，只定位到块，不读正文。');
	const [left, right] = full ? await Promise.all([read(before.path, 'request.json'), read(after.path, 'request.json')]) : [];
	console.log([...lines, ...compare(a.manifest, b.manifest, left, right)].join('\n'));
}

if (import.meta.main) main().catch(error => {
	console.error(error instanceof SyntaxError ? '记录损坏，无法比较。' : error.code === 'ENOENT' ? '没有找到记录目录或文件。' : error.message);
	process.exitCode = 1;
});
