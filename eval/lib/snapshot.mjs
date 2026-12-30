// 仅对可信、已停止且无旁路日志的评测快照使用；绝不尝试合并 WAL 或修复数据库。
import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { check } from './evidence.mjs';

export function withSnapshot(file, query) {
	const dir = dirname(file);
	const stat = lstatSync(file);
	check(basename(file) === 'runtime.sqlite' && lstatSync(dir).isDirectory() && stat.isFile() && stat.nlink === 1, '需要普通的 runtime.sqlite 快照，拒绝链接');
	const clean = () => check(!readdirSync(dir).some(n => /^runtime\.sqlite-/i.test(n)), '快照含 WAL、SHM 或日志，不能按静态库读取');
	clean();
	const url = pathToFileURL(file);
	url.search = 'mode=ro&immutable=1';
	const db = new DatabaseSync(url.href, { readOnly: true });
	try {
		db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
		check(db.prepare("SELECT type FROM sqlite_schema WHERE name='model_requests'").get()?.type === 'table', '缺少请求表');
		const value = query(db);
		clean();
		const after = lstatSync(file);
		check(after.ino === stat.ino && after.size === stat.size && after.mtimeMs === stat.mtimeMs, '读取过程中快照变化');
		return value;
	} finally {
		db.close();
	}
}
