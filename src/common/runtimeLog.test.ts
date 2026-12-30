import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createWriteStream, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { transports } from 'winston';
import { temporaryDirectory } from '../testing.ts';
import { RuntimeLog } from './runtimeLog.ts';

const filenames = (directory: string) => readdirSync(join(directory, 'logs')).filter(name => /^runtime\d*\.log$/.test(name)).sort();
const entries = (directory: string) => filenames(directory).flatMap(name => readFileSync(join(directory, 'logs', name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));

test('Winston 按实例写 JSON Lines，关闭会刷新，跨重启轮转保留五份', async t => {
	const directory = temporaryDirectory(t);
	const other = temporaryDirectory(t);
	const alternate = new RuntimeLog(other, 400);
	alternate.write('runtime.started', { port: 9 });
	for (let boot = 0; boot < 3; boot++) {
		const log = new RuntimeLog(directory, 400);
		for (let attempt = 0; attempt < 8; attempt++) log.write('model.request.retry', { attempt, runId: boot, code: 'rate_limit_exceeded' });
		log.write('runtime.closed');
		await log.close();
	}
	await alternate.close();
	assert.deepEqual(filenames(directory), ['runtime.log', 'runtime1.log', 'runtime2.log', 'runtime3.log', 'runtime4.log']);
	assert.equal(entries(directory).filter(entry => entry.event === 'model.request.retry' && entry.runId === 2).length, 8);
	assert.equal(entries(other).length, 1);
	assert.equal(entries(other)[0].port, 9);
});

test('同一实例在满文件关闭后间隔写入，继续轮转且退出刷新末条', { timeout: 5000 }, async t => {
	const directory = temporaryDirectory(t);
	const warnings: unknown[] = [];
	t.mock.method(process.stderr, 'write', (message: unknown) => { warnings.push(message); return true; });
	const prototype = transports.File.prototype as unknown as { _createStream(source: object): WriteStream };
	const original = prototype._createStream;
	const streams: WriteStream[] = [];
	let nextClose = Promise.resolve();
	t.mock.method(prototype, '_createStream', function (this: typeof prototype, source: object) {
		const stream = original.call(this, source);
		streams.push(stream);
		void once(stream, 'close').then(() => resolveClosed());
		return stream;
	});
	let resolveClosed = () => {};
	const expectClose = () => { nextClose = new Promise<void>(resolve => { resolveClosed = resolve; }); };
	const log = new RuntimeLog(directory, 220);
	t.after(() => log.close());
	for (let cycle = 0; cycle < 4; cycle++) {
		expectClose();
		log.write('runtime.started', { port: cycle });
		log.write('model.request.failed', { attempt: 1, requestId: cycle, code: 'context_length_exceeded' });
		await nextClose;
	}
	log.write('runtime.closed');
	await log.close();
	assert.deepEqual(filenames(directory), ['runtime.log', 'runtime1.log', 'runtime2.log', 'runtime3.log', 'runtime4.log']);
	assert.deepEqual(entries(directory).filter(entry => entry.event === 'model.request.failed').map(entry => entry.requestId), [3, 2, 1, 0]);
	assert.equal(entries(directory)[0].event, 'runtime.closed');
	assert.equal(warnings.length, 0);
	assert.ok(streams.every(stream => stream.closed));
	renameSync(join(directory, 'logs', 'runtime.log'), join(directory, 'logs', 'closed.log'));
});

test('日志字段按白名单，初始化和异步写出失败均只告警一次', async t => {
	const warnings: unknown[] = [];
	t.mock.method(process.stderr, 'write', (...args: unknown[]) => { warnings.push(args[0]); return true; });
	const directory = temporaryDirectory(t);
	const log = new RuntimeLog(directory);
	const fields = { code: 'sk-TEST-CREDENTIAL', requestId: 3, body: 'prompt leak', url: 'https://example.test/?secret=value' };
	log.write('model.request.failed', fields);
	await log.close();
	const saved = JSON.stringify(entries(directory));
	assert.doesNotMatch(saved, /TEST-CREDENTIAL|prompt leak|example\.test/);
	assert.match(saved, /"requestId":3/);

	const invalid = temporaryDirectory(t);
	writeFileSync(join(invalid, 'logs'), '占用目录名');
	const disabled = new RuntimeLog(invalid);
	disabled.write('runtime.closed');
	await disabled.close();
	assert.equal(warnings.length, 1);

	const blocked = temporaryDirectory(t);
	mkdirSync(join(blocked, 'logs', 'runtime.log'), { recursive: true });
	const output = new RuntimeLog(blocked);
	output.write('runtime.started');
	await output.close();
	assert.equal(warnings.length, 2);
	assert.doesNotMatch(String(warnings), /E:|runtime\.log|占用/);
});

test('模拟文件输出端磁盘满后停用，退出不因等待日志失败', async t => {
	const directory = temporaryDirectory(t);
	const warnings: string[] = [];
	t.mock.method(process.stderr, 'write', (message: string) => { warnings.push(message); return true; });
	const prototype = transports.File.prototype as unknown as { _createStream(source: object): ReturnType<typeof createWriteStream> };
	const original = prototype._createStream;
	t.mock.method(prototype, '_createStream', function (this: typeof prototype, source: object) {
		const stream = original.call(this, source);
		stream.once('open', () => stream.destroy(Object.assign(new Error('不应记录的文件路径或内容'), { code: 'ENOSPC' })));
		return stream;
	});
	const log = new RuntimeLog(directory);
	log.write('runtime.started');
	await log.close();
	log.write('runtime.closed');
	assert.equal(warnings.length, 1);
	assert.doesNotMatch(warnings[0]!, /ENOSPC|文件路径/);
});
