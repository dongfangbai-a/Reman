import { closeSync, mkdirSync, openSync, readSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from './common/errors.ts';
import { EventHub } from './common/events.ts';
import { RUNTIME_DATABASE_FILE } from './dataDirectory.ts';
import { assertSupportedVersion, Database, REMAN_APPLICATION_ID } from './database/database.ts';
import { DataDirectoryLock } from './database/lock.ts';

export const CLI_USAGE = `用法：
  reman --help
  reman start [--data-dir <目录>] [--port <端口>]
  reman init  [--data-dir <目录>]

不指定目录时使用当前目录。init 仅初始化新目录或空目录，start 只启动已初始化的 Reman 实例。
不指定端口或传 0 时优先沿用上次端口，不可用时自动分配。`;

type CliCommand = { readonly action: 'help' }
	| { readonly action: 'init'; readonly dataDirectory: string }
	| { readonly action: 'start'; readonly dataDirectory: string; readonly port: number };

export function parseCliCommand(args: readonly string[], cwd = process.cwd()): CliCommand {
	const [action, ...options] = args;
	if (action === undefined || (args.length === 1 && (action === '--help' || action === '-h'))) return { action: 'help' };
	if (action !== 'start' && action !== 'init') throw new Error(`未知命令：${action}。请运行 reman --help。`);
	const { values } = parseArgs({ args: options, options: {
		help: { type: 'boolean', short: 'h' }, 'data-dir': { type: 'string' }, port: { type: 'string' },
	} });
	if (values.help) return { action: 'help' };
	const dir = values['data-dir'];
	if (dir !== undefined && !dir.trim()) throw new Error('--data-dir 不能为空');
	const dataDirectory = resolve(cwd, dir ?? '.');
	if (action === 'init') {
		if (values.port !== undefined) throw new Error('reman init 不接受 --port，请在 start 时指定');
		return { action, dataDirectory };
	}
	const rawPort = values.port;
	const port = rawPort === undefined ? 0 : Number(rawPort);
	if (rawPort !== undefined && (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port > 65535)) {
		throw new Error('--port 必须是 0–65535 的整数，0 表示自动选择');
	}
	return { action, dataDirectory, port };
}

/** 只读主文件固定头，不打开 SQLite，避免在被拒绝的目录里创建 WAL/SHM。 */
export function assertRemanDataDirectory(directory: string): void {
	const path = join(directory, RUNTIME_DATABASE_FILE);
	const header = Buffer.alloc(100); // SQLite 固定文件头；版本在 60、标记在 68，均为大端整数。
	let size: number;
	try {
		const file = openSync(path, 'r');
		try { size = readSync(file, header, 0, header.length, 0); }
		finally { closeSync(file); }
	} catch (error) {
		throw new Error(`无法读取 Reman 数据目录 ${directory} 中的 ${RUNTIME_DATABASE_FILE}：${errorMessage(error)}`);
	}
	if (size !== header.length || header.toString('ascii', 0, 16) !== 'SQLite format 3\0') throw new Error(`${path} 不是有效的 SQLite 数据库`);
	if (header.readUInt32BE(68) !== REMAN_APPLICATION_ID) {
		throw new Error(`${directory} 不是 reman start 支持的数据目录（数据库缺少 Reman 标记或标记不符）。旧实例请按原方式启动。`);
	}
	const initializedVersion = header.readUInt32BE(60);
	if (initializedVersion === 0) throw new Error('Reman 数据库未初始化，不能用 start 建库');
	assertSupportedVersion(initializedVersion);
	// 新库先在非 WAL 事务中写入上述身份和初始化版本。数据库正式打开后，SQLite 会读取 WAL 中更新的表结构和版本。
}

/** 只在新目录或空目录建库；运行时的其他文件在第一次 start 时生成。 */
export async function initRemanDataDirectory(directory: string): Promise<void> {
	mkdirSync(directory, { recursive: true });
	const notEmpty = () => new Error(`不能初始化非空目录：${directory}。请选择空目录或指定一个新目录。`);
	if (readdirSync(directory).length > 0) throw notEmpty();
	const lock = await DataDirectoryLock.acquire(directory);
	try {
		// 拿到锁后重新检查，只忽略锁本身生成的文件。
		const lockFiles = new Set(['runtime.lock', 'runtime.lock-journal', 'runtime.lock-owner']);
		if (readdirSync(directory).some(name => !lockFiles.has(name))) throw notEmpty();
		Database.open(join(directory, RUNTIME_DATABASE_FILE), new EventHub()).close();
	} finally {
		lock.release();
	}
}
