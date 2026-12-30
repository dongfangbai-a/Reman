import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const REQUEST_ARCHIVE_FORMAT = 'reman.model-request.v1';
export const REQUEST_ARCHIVE_LIMIT = 256 * 1024 * 1024;
const MAX_RECORDS = 256;
const FILES = new Set(['metadata.json', 'manifest.json', 'request.json', 'blocks.txt']);
const MEMBER = /^M_[A-Z0-9]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FOLDER = /^([1-9]\d*)-(response|optimization)-([1-9]\d*)$/;

async function directory(parent: string, name: string): Promise<string> {
	const path = join(parent, name);
	try { await mkdir(path, { mode: 0o700 }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
	// 不把调试正文写进符号链接或 junction 指向的其他位置。
	if (!(await lstat(path)).isDirectory()) throw new Error('invalid directory');
	return path;
}

async function directories(parent: string, pattern: RegExp): Promise<string[]> {
	return (await readdir(parent, { withFileTypes: true })).filter(entry => entry.isDirectory() && pattern.test(entry.name)).map(entry => entry.name);
}

/** CLI 和轮转使用同一个布局，不递归搜索目录外的文件。 */
export async function listAttempts(root: string) {
	const records: { path: string; memberId: string; requestId: number; attempt: number; kind: string }[] = [];
	for (const memberId of await directories(root, MEMBER)) {
		for (const date of await directories(join(root, memberId), DATE)) {
			const parent = join(root, memberId, date);
			for (const folder of await directories(parent, FOLDER)) {
				const [, id, kind, attempt] = FOLDER.exec(folder)!;
				records.push({ path: join(parent, folder), memberId, requestId: Number(id), kind: kind!, attempt: Number(attempt) });
			}
		}
	}
	return records.sort((a, b) => a.requestId - b.requestId || a.attempt - b.attempt);
}

// 只轮转格式标记、成员和编号都匹配的自有文件。不递归删除、跟随链接或清空外来文件。
async function makeRoom(root: string, available: number): Promise<void> {
	const owned: { path: string; files: string[]; bytes: number }[] = [];
	let total = 0;
	for (const record of await listAttempts(root)) {
		const entries = await readdir(record.path, { withFileTypes: true });
		if (!entries.some(f => f.name === 'metadata.json') || entries.some(f => !f.isFile() || !FILES.has(f.name))) continue;
		const meta = join(record.path, 'metadata.json');
		if ((await lstat(meta)).size > 16384) continue;
		let data;
		try { data = JSON.parse(await readFile(meta, 'utf8')); }
		catch (error) { if (error instanceof SyntaxError) continue; throw error; }
		if (data?.format !== REQUEST_ARCHIVE_FORMAT || data.memberId !== record.memberId || data.requestId !== record.requestId
			|| data.attempt !== record.attempt || data.kind !== record.kind) continue;
		const files = entries.map(entry => join(record.path, entry.name));
		const sizes = await Promise.all(files.map(file => lstat(file)));
		if (sizes.some(s => !s.isFile() || s.nlink !== 1)) continue;
		const bytes = sizes.reduce((sum, s) => sum + s.size, 0);
		owned.push({ path: record.path, files, bytes });
		total += bytes;
	}
	while (owned.length >= MAX_RECORDS || total > available) {
		const oldest = owned.shift()!;
		for (const file of oldest.files) await unlink(file);
		await rmdir(oldest.path);
		total -= oldest.bytes;
	}
}

export async function archiveAttempt(dataDirectory: string, id: { memberId: string; requestId: number; kind: string; attempt: number; startedAt: number }, files: Record<string, string>, limit: number): Promise<void> {
	const folder = `${id.requestId}-${id.kind}-${id.attempt}`;
	if (!MEMBER.test(id.memberId) || !FOLDER.test(folder) || Object.keys(files).some(name => !FILES.has(name))) throw new Error('invalid debug path');
	const bytes = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
	if (bytes > limit) throw new Error('record too large');
	const root = await directory(await directory(dataDirectory, 'debug'), 'model-requests');
	const parent = await directory(await directory(root, id.memberId), new Date(id.startedAt).toISOString().slice(0, 10));
	const destination = join(parent, folder);
	if ((await readdir(parent)).includes(folder)) throw new Error('duplicate attempt');
	await makeRoom(root, limit - bytes);
	const temp = await mkdtemp(join(parent, '.writing-'));
	try {
		for (const [name, text] of Object.entries(files)) await writeFile(join(temp, name), text, { flag: 'wx', mode: 0o600 });
		await rename(temp, destination);
	} catch (error) {
		for (const name of Object.keys(files)) await unlink(join(temp, name)).catch(() => {});
		await rmdir(temp).catch(() => {});
		throw error;
	}
}
