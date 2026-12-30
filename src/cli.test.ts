import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { EventHub } from './common/events.ts';
import { RUNTIME_DATABASE_FILE } from './dataDirectory.ts';
import { Database, REMAN_APPLICATION_ID } from './database/database.ts';
import { SCHEMA_VERSION } from './database/schema.ts';
import { assertRemanDataDirectory, initRemanDataDirectory, parseCliCommand } from './cli.ts';

function directory(t: TestContext): string {
	const path = mkdtempSync(join(tmpdir(), 'reman-cli-'));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

test('reman：数据目录和端口独立解析，默认当前目录和自动选端口', () => {
	const cwd = resolve('工作目录');
	assert.deepEqual(parseCliCommand(['start'], cwd), { action: 'start', dataDirectory: cwd, port: 0 });
	assert.deepEqual(parseCliCommand(['start', '--port', '6200'], cwd), { action: 'start', dataDirectory: cwd, port: 6200 });
	assert.deepEqual(parseCliCommand(['start', '--data-dir', '子 目录'], cwd), { action: 'start', dataDirectory: join(cwd, '子 目录'), port: 0 });
	assert.deepEqual(parseCliCommand(['start', '--data-dir', '子目录', '--port=0'], cwd), { action: 'start', dataDirectory: join(cwd, '子目录'), port: 0 });
	assert.deepEqual(parseCliCommand(['init'], cwd), { action: 'init', dataDirectory: cwd });
	for (const args of [['-h'], ['init', '--help'], ['start', '-h']]) assert.deepEqual(parseCliCommand(args, cwd), { action: 'help' });
	for (const port of ['', '-1', '65536', '1e3', '你好']) assert.throws(() => parseCliCommand(['start', `--port=${port}`], cwd), /--port/);
	assert.throws(() => parseCliCommand(['init', '--port=6200'], cwd), /reman init 不接受 --port/);
	assert.throws(() => parseCliCommand(['start', '--data-dir='], cwd), /不能为空/);
});

function runCli(directory: string, ...args: string[]) {
	return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./main.ts', import.meta.url)), '--cli', ...args], {
		cwd: directory, encoding: 'utf8', timeout: 10000,
	});
}

test('reman：不带参数与 --help 均显示命令用法，不初始化当前目录', t => {
	const root = directory(t);
	for (const args of [[], ['--help']]) {
		const result = runCli(root, ...args);
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /reman init /);
		assert.match(result.stdout, /reman start /);
	}
	const invalid = runCli(root, 'unknown');
	assert.ifError(invalid.error);
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /reman --help/);
	assert.deepEqual(readdirSync(root), []);
});

function assertRejectedWithoutRuntimeWrites(directory: string, error: RegExp): void {
	const before = readdirSync(directory).sort();
	const models = join(directory, 'models.json');
	const config = readFileSync(models);
	const result = runCli(directory, 'start');
	assert.ifError(result.error);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, error);
	assert.deepEqual(readdirSync(directory).filter(name => !/^runtime\.(?:lock|sqlite)(?:-wal|-shm)?$/.test(name)).sort(),
		before.filter(name => !/^runtime\.(?:lock|sqlite)(?:-wal|-shm)?$/.test(name)));
	assert.deepEqual(readFileSync(models), config);
}

test('只识别有标记的库：空目录、无标记的旧库和不相干的库不被接管', t => {
	const root = directory(t);
	assert.throws(() => assertRemanDataDirectory(root), /无法读取/);
	assert.deepEqual(readdirSync(root), []);
	const path = join(root, RUNTIME_DATABASE_FILE);
	Database.open(path, new EventHub()).close();
	assert.doesNotThrow(() => assertRemanDataDirectory(root));
	for (const applicationId of [0, 1234]) {
		const db = new DatabaseSync(path);
		db.exec(`PRAGMA application_id = ${applicationId}`);
		db.close();
		const before = readdirSync(root).sort();
		const dbBytes = readFileSync(path);
		assert.throws(() => assertRemanDataDirectory(root), /缺少 Reman 标记或标记不符/);
		assert.deepEqual(readdirSync(root).sort(), before);
		assert.deepEqual(readFileSync(path), dbBytes);
		// 没有新增数据库迁移：从普通入口再次打开也不改旧文件头。
		Database.open(path, new EventHub()).close();
		const readOnly = new DatabaseSync(path, { readOnly: true });
		try { assert.equal(readOnly.prepare('PRAGMA application_id').get()?.['application_id'], applicationId); }
		finally { readOnly.close(); }
	}
});

test('reman init 仅接受新目录或空目录，创建带标记的新库而不启动', async t => {
	const root = directory(t);
	const created = join(root, '新 目录');
	await initRemanDataDirectory(created);
	assert.doesNotThrow(() => assertRemanDataDirectory(created));
	assert.deepEqual(readdirSync(created).filter(name => !/\.(sqlite|lock)-(wal|shm|journal)$/.test(name)).sort(), ['runtime.lock', RUNTIME_DATABASE_FILE]);
	await assert.rejects(initRemanDataDirectory(created), /不能初始化非空目录/);
	const occupied = directory(t);
	writeFileSync(join(occupied, 'keep.txt'), 'keep');
	await assert.rejects(initRemanDataDirectory(occupied), /不能初始化非空目录/);
	assert.deepEqual(readdirSync(occupied), ['keep.txt']);
	const empty = directory(t);
	await initRemanDataDirectory(empty);
	const db = new DatabaseSync(join(empty, RUNTIME_DATABASE_FILE), { readOnly: true });
	try { assert.equal(db.prepare('PRAGMA application_id').get()?.['application_id'], REMAN_APPLICATION_ID); }
	finally { db.close(); }
});

test('只有标记甚至版本但没有表时，start 不会创建数据库或表', t => {
	const root = directory(t);
	const path = join(root, RUNTIME_DATABASE_FILE);
	assert.throws(() => Database.open(path, new EventHub(), undefined, true));
	assert.equal(existsSync(path), false);
	const blank = new DatabaseSync(path);
	blank.exec(`PRAGMA application_id = ${REMAN_APPLICATION_ID}`);
	blank.close();
	assert.throws(() => assertRemanDataDirectory(root), /未初始化/);
	assert.throws(() => Database.open(path, new EventHub(), undefined, true), /未初始化/);
	const db = new DatabaseSync(path);
	db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
	db.close();
	assert.throws(() => Database.open(path, new EventHub(), undefined, true), /未初始化/);
	writeFileSync(join(root, 'models.json'), 'untouched fixture');
	assertRejectedWithoutRuntimeWrites(root, /未初始化/);
	const check = new DatabaseSync(path);
	try { assert.deepEqual(check.prepare('SELECT name FROM sqlite_schema').all(), []); }
	finally { check.close(); }
});

test('主文件中的初始化标记不会因 WAL 未检查点而消失，正式打开仍读取 WAL 版本', t => {
	const root = directory(t);
	const path = join(root, RUNTIME_DATABASE_FILE);
	Database.open(path, new EventHub()).close();
	const writing = new DatabaseSync(path);
	try {
		writing.exec(`PRAGMA wal_autocheckpoint=0; PRAGMA user_version=${SCHEMA_VERSION + 1}`);
		assert.doesNotThrow(() => assertRemanDataDirectory(root));
		assert.throws(() => Database.open(path, new EventHub(), undefined, true), /更新版本的 Reman/);
		writeFileSync(join(root, 'models.json'), 'untouched fixture');
		assertRejectedWithoutRuntimeWrites(root, /更新版本的 Reman/);
	} finally { writing.close(); }
});

test('识别库的身份后仍单独检查版本', t => {
	const root = directory(t);
	const path = join(root, RUNTIME_DATABASE_FILE);
	Database.open(path, new EventHub()).close();
	const db = new DatabaseSync(path);
	db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
	db.close();
	assert.throws(() => assertRemanDataDirectory(root), /更新版本的 Reman/);
});
