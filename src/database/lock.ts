import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isRecord } from '../common/json.ts';

/**
 * 抢不到锁时最多等这么久再下结论：上一个运行时刚退出时，系统放锁、SQLite 回滚热日志都还要一点时间；
 * 用 npm start 时 Ctrl+C 也可能先杀掉外层，里面那个进程过一会儿才退。
 */
const WAIT_MS = 10_000;
const RETRY_MS = 100;
/** 只用来告诉后来的人锁在谁手里；真正的锁仍然是 SQLite 的独占锁，文件过期不会挡住启动。 */
const OWNER_FILE = 'runtime.lock-owner';

/**
 * 数据目录的排他锁：一个数据目录同一时间只允许一个运行时。
 * 借用 SQLite 的独占锁（操作系统级文件锁），进程退出（包括崩溃）时由系统自动释放。
 */
export class DataDirectoryLock {
	private readonly db: DatabaseSync;
	private readonly ownerFile: string;
	private readonly startedAt = Date.now();
	private released = false;

	private constructor(db: DatabaseSync, ownerFile: string) {
		this.db = db;
		this.ownerFile = ownerFile;
	}

	static async acquire(dataDirectory: string, waitMs = WAIT_MS): Promise<DataDirectoryLock> {
		const path = join(dataDirectory, 'runtime.lock');
		const deadline = Date.now() + waitMs;
		for (;;) {
			const db = new DatabaseSync(path, { timeout: 0 });
			try {
				db.exec('PRAGMA locking_mode = EXCLUSIVE');
				db.exec('BEGIN EXCLUSIVE');
				const lock = new DataDirectoryLock(db, join(dataDirectory, OWNER_FILE));
				lock.writeOwner();
				return lock;
			} catch {
				db.close();
				if (Date.now() >= deadline) throw new Error(describeHolder(dataDirectory));
				await delay(RETRY_MS);
			}
		}
	}

	/** 退出清理开始前标一下，让后来的人知道锁是被一个正在退出的进程占着。 */
	markStopping(): void {
		if (this.released) return;
		this.writeOwner(true);
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		try {
			rmSync(this.ownerFile, { force: true });
		} catch {
			// 只是提示文件，删不掉也不影响放锁。
		}
		try {
			this.db.exec('ROLLBACK');
		} finally {
			this.db.close();
		}
	}

	private writeOwner(stopping = false): void {
		try {
			writeFileSync(this.ownerFile, JSON.stringify({ pid: process.pid, startedAt: this.startedAt, ...(stopping ? { stopping: true } : {}) }), { mode: 0o600 });
		} catch {
			// 只是提示文件，写不出来不影响启动。
		}
	}
}

/**
 * 占着锁的是谁：优先用还在运行的进程号；runtime.json 里有端口，退出清理开始后它已经删了，
 * 再用 owner 文件里的进程号和「正在退出」标记。owner 过期只会得到一句过期提示，不影响抢锁。
 */
function describeHolder(dataDirectory: string): string {
	const runtime = readHolder(join(dataDirectory, 'runtime.json'));
	const owner = readOwner(join(dataDirectory, OWNER_FILE));
	if (owner?.stopping && isAlive(owner.pid)) return `数据目录 ${dataDirectory} 已被另一个运行时占用：上一次的进程 ${owner.pid} 正在退出，锁放开前请稍等`;
	const pid = [runtime?.pid, owner?.pid].find(value => value !== undefined && isAlive(value)) ?? runtime?.pid ?? owner?.pid;
	const port = runtime?.pid === pid ? runtime?.port : owner?.port ?? runtime?.port;
	if (!pid) return `数据目录 ${dataDirectory} 已被另一个运行时占用`;
	if (!isAlive(pid)) return `数据目录 ${dataDirectory} 已被另一个运行时占用：上一次的进程 ${pid} 已经不在了，锁还没放开，过几秒再启动一次`;
	return `数据目录 ${dataDirectory} 已被另一个运行时占用（进程 ${pid} 还在运行，端口 ${port ?? '?'}）。要结束它：taskkill /pid ${pid} /f`;
}

function readHolder(file: string): { pid: number; port?: number } | undefined {
	return readJsonFile(file, parsed => {
		if (typeof parsed['pid'] !== 'number' || parsed['pid'] <= 0) return undefined;
		return typeof parsed['port'] === 'number' ? { pid: parsed['pid'], port: parsed['port'] } : { pid: parsed['pid'] };
	});
}

function readOwner(file: string): { pid: number; port?: number; stopping?: boolean } | undefined {
	return readJsonFile(file, parsed => {
		if (typeof parsed['pid'] !== 'number' || parsed['pid'] <= 0) return undefined;
		return {
			pid: parsed['pid'],
			...(typeof parsed['port'] === 'number' ? { port: parsed['port'] } : {}),
			...(parsed['stopping'] === true ? { stopping: true } : {}),
		};
	});
}

function readJsonFile<T>(file: string, parse: (value: Record<string, unknown>) => T | undefined): T | undefined {
	try {
		if (!existsSync(file)) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
		if (!isRecord(parsed)) return undefined;
		return parse(parsed);
	} catch {
		return undefined;
	}
}

/** pid 这个进程还在不在（没有权限看别的用户的进程也算在）。 */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

async function delay(ms: number): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, ms));
}
