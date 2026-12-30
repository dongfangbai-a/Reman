import assert from 'node:assert/strict';
import { setImmediate as immediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secrets } from '../common/secrets.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import { ModelError, requestBody, type IModelClient, type IModelRequest, type IModelResponse } from '../models/client.ts';
import { ModelConfig } from '../models/config.ts';
import { Runtime } from '../runtime.ts';
import { addAi, isCompaction } from '../testing.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';
import type { ITool } from '../tools/tools.ts';
import { compactionPrompt } from './compactionPrompt.ts';
import type { Optimizer } from './optimizer.ts';
import { readRunDiagnostics } from './requestDiagnostics.ts';

const quota = () => new ModelError('http_429', 'fixture', { source: 'sdk.http', httpStatus: 429, code: 'insufficient_quota' });
const wait = (seconds: number) => new ModelError('http_503', 'fixture', { source: 'sdk.http', httpStatus: 503, retryAfter: String(seconds) });
const success = { output: [], usage: { inputTokens: 12, outputTokens: 0 } };

function fixture(t: TestContext, extraTools: readonly ITool[] = []) {
	const directory = mkdtempSync(join(tmpdir(), 'reman-schedule-test-'));
	const start = Date.now();
	let now = start;
	const secrets = Secrets.temporary();
	const config = {
		defaultModel: { provider: 'a', model: 'alpha' },
		providers: [{ id: 'a', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture', models: [{ model: 'alpha', contextWindow: 1_000_000, vision: true }] },
			{ id: 'b', baseUrl: 'http://127.0.0.1:2', apiKey: 'fixture', models: [{ model: 'beta', contextWindow: 1_000_000, vision: true }] }],
	};
	const requests: IModelRequest[] = [];
	let reply = (_request: IModelRequest, _signal: AbortSignal): IModelResponse | Promise<IModelResponse> => { throw quota(); };
	const client: IModelClient = { async respond(request, signal) { requests.push(request); return reply(request, signal); } };
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null,
		now: () => now, secrets, models: new ModelConfig(() => config), modelClient: client, extraTools, autoApprove: false });
	let runtime = open();
	const { memberId } = addAi(runtime, '调度样例', { tools: [], directMessage: 'all' });
	const human = runtime.members.createHuman('合成用户');
	let closed = false;
	t.after(async () => {
		if (!closed) await runtime.close();
		rmSync(directory, { recursive: true, force: true });
	});
	return {
		get runtime() { return runtime; }, memberId, human, config, requests, secrets,
		set reply(next: typeof reply) { reply = next; },
		now: () => now,
		advance(ms: number) { now += ms; },
		async reopen(dispatch = true) {
			await runtime.close();
			closed = true;
			runtime = open();
			closed = false;
			if (dispatch) runtime.runs.start();
		},
		input(text = '合成输入') { runtime.timeline.appendUserInput(memberId, { text }); },
		state() { return runtime.db.get<{ seen: number; consumed: number; pending: number | null }>(`SELECT seen_through_item_id AS seen,
			wake_consumed_through_item_id AS consumed, pending_backlog_through_item_id AS pending FROM member_states WHERE member_id = ?`, memberId)!; },
	};
}

async function until(predicate: () => boolean): Promise<void> {
	for (let index = 0; index < 1000 && !predicate(); index++) await immediate();
	assert.ok(predicate(), '等待测试阶段');
}

const status = (f: ReturnType<typeof fixture>) => f.runtime.runs.list(f.memberId).map(run => run.status);

async function seedCompaction(f: ReturnType<typeof fixture>): Promise<void> {
	f.reply = () => ({ output: [], usage: undefined });
	f.config.providers[0]!.models[0]!.contextWindow = 200_000;
	f.runtime.runs.start();
	for (let index = 0; index < 20; index++) {
		f.input(`旧讨论 ${index} ${'历史对话'.repeat(900)}`);
		await f.runtime.runs.idle();
	}
}

function prune(request: IModelRequest, count = 5): IModelResponse {
	const ids = request.input.flatMap(item => {
		const value = item as { content?: { text?: string }[] };
		const match = /^\[content (\d+)\]/.exec(value.content?.[0]?.text ?? '');
		return match ? [Number(match[1])] : [];
	}).slice(0, count);
	return { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ ops: [{ op: 'prune', ids }], memory: [] }) }] }], usage: undefined };
}

for (const [name, failure] of [
	['超限', () => new ModelError('http_400', 'fixture', { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' })],
	['余额', quota], ['上游禁止', () => new ModelError('http_503', 'fixture', { source: 'sdk.http', httpStatus: 503, retryAllowed: false })],
	['等待过长', () => wait(120)],
] as const) test(`旧唤醒只领取一次：${name}后重启十次、暂缓更新、静默说明和软删恢复`, async t => {
	const f = fixture(t);
	f.reply = () => { throw failure(); };
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const original = f.runtime.runs.list(f.memberId)[0]!;
	assert.equal(original.status, 'failed');
	assert.deepEqual([f.state().seen, f.state().consumed], [0, 1]);
	for (let attempt = 0; attempt < 10; attempt++) {
		await f.reopen();
		f.runtime.runs.beginRestartBarrier('fixture');
		f.runtime.timeline.appendChangeNotice(f.memberId, { text: '静默', brief: '静默' });
		f.runtime.runs.cancelRestartBarrier();
		await f.runtime.runs.idle();
	}
	f.runtime.memberFolders.remove(f.memberId);
	f.runtime.restoreMember(f.memberId);
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	assert.equal(f.runtime.runs.list(f.memberId)[0]?.runId, original.runId);
	assert.deepEqual([f.runtime.work.snapshot(f.memberId).state, f.runtime.work.snapshot(f.memberId).stopReason], ['pending', 'failed']);
	assert.equal(f.state().seen, 0);
});

for (const real of [true, false]) test(`在途${real ? '私聊' : '静默说明'}保留独立唤醒资格`, async t => {
	const f = fixture(t);
	let finish: (error: Error) => void = () => undefined;
	f.reply = () => f.requests.length === 1 ? new Promise((_resolve, reject) => { finish = reject; }) : success;
	f.runtime.runs.start();
	f.input('原输入');
	await until(() => f.requests.length === 1);
	if (real) f.runtime.messages.send(f.human.memberId, { kind: 'direct', memberId: f.memberId }, '新私聊');
	else f.runtime.timeline.appendChangeNotice(f.memberId, { text: '新静默说明', brief: '说明' });
	f.runtime.runs.beginRestartBarrier('fixture');
	finish(quota());
	await f.runtime.runs.idle();
	assert.deepEqual([f.state().seen, f.state().consumed], [0, 1]);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, real ? 2 : 1);
	if (real) assert.match(JSON.stringify(f.requests[1]?.input), /原输入.*新私聊/);
});

test('成员快速模式在同一请求的下次发送生效，换模型不重置且分别保存每次尝试的发出和实报', async t => {
	const f = fixture(t);
	const member = () => f.runtime.members.requireAi(f.memberId);
	assert.equal(member().fastMode, undefined);
	const enable = () => f.runtime.memberFolders.setModel(f.memberId, null, null, true);
	assert.equal(enable().fastMode, true);
	assert.equal(f.runtime.memberFolders.setModel(f.memberId, { provider: 'b', name: 'beta' }, 'high').fastMode, true);
	assert.throws(() => f.runtime.memberFolders.setModel(f.memberId, null, null, 'true'), /fastMode 必须是布尔值/);
	assert.equal(member().model?.model, 'beta');
	assert.equal((await f.runtime.runs.contextPreview(f.memberId)).params.service_tier, 'priority');
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	t.mock.method(Math, 'random', () => 0);
	f.reply = () => {
		if (f.requests.length === 1) throw new ModelError('http_503', 'fixture', { source: 'sdk.http', httpStatus: 503, retryAfter: '5' }, undefined, undefined, 'flex');
		return { ...success, serviceTier: 'default' };
	};
	f.runtime.runs.start();
	f.input();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	const { requestId: id, retry } = f.runtime.runs.activity(f.memberId)!.request!;
	const delay = retry!.at - f.now();
	assert.equal(f.runtime.memberFolders.setModel(f.memberId, { provider: 'a', name: 'alpha' }, 'high', false).fastMode, undefined);
	assert.ok(!('service_tier' in (await f.runtime.runs.contextPreview(f.memberId)).params));
	await immediate();
	f.advance(delay);
	t.mock.timers.tick(delay);
	await until(() => f.requests.length === 2);
	await f.runtime.runs.idle();
	assert.deepEqual(f.requests.map(request => [request.model, requestBody(request).service_tier]), [['beta', 'priority'], ['alpha', undefined]]);
	const main = f.runtime.db.get<Record<string, unknown>>('SELECT requested_fast_mode, response_service_tier FROM model_requests WHERE request_id = ?', id);
	assert.deepEqual({ ...main }, { requested_fast_mode: 0, response_service_tier: 'default' });
	const attempts = f.runtime.db.all<Record<string, unknown>>('SELECT requested_fast_mode, response_service_tier FROM model_request_attempts WHERE request_id = ? ORDER BY attempt', id);
	assert.deepEqual(attempts.map(row => ({ ...row })), [
		{ requested_fast_mode: 1, response_service_tier: 'flex' }, { requested_fast_mode: 0, response_service_tier: 'default' },
	]);
});

test('等待重试的用量和时间不计入速度，重启后仍只统计成功尝试', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	t.mock.method(Math, 'random', () => 0);
	f.reply = () => {
		if (f.requests.length === 1) throw new ModelError('http_503', 'fixture', { source: 'sdk.http', httpStatus: 503, retryAfter: '5' }, { outputTokens: 999 });
		return { output: [], outputDurationMs: 800, usage: { outputTokens: 40 } };
	};
	f.runtime.runs.start();
	f.input();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	assert.equal(f.runtime.runs.activity(f.memberId)?.run.outputSpeed, undefined);
	const delay = f.runtime.runs.activity(f.memberId)!.request!.retry!.at - f.now();
	await immediate();
	f.advance(delay);
	t.mock.timers.tick(delay);
	await f.runtime.runs.idle();
	const expected = { outputTokens: 40, durationMs: 800, requests: 1 };
	assert.equal(f.requests.length, 2);
	assert.deepEqual(f.runtime.runs.list(f.memberId)[0]?.outputSpeed, expected);
	await f.reopen(false);
	assert.deepEqual(f.runtime.runs.list(f.memberId)[0]?.outputSpeed, expected);
});

for (const restart of [false, true]) test(`等待时切换供应商${restart ? '并重启' : ''}，原请求续跑并保留晚到消息`, async t => {
	const f = fixture(t);
	f.reply = () => { if (f.requests.length === 1) throw wait(5); return success; };
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	t.mock.method(Math, 'random', () => 0);
	f.runtime.runs.start();
	f.input('原请求');
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	const first = f.runtime.runs.activity(f.memberId)!.request!;
	const runId = f.runtime.runs.list(f.memberId)[0]!.runId;
	const row = () => f.runtime.db.get<{ through: number; nextAt: number; phase: string }>('SELECT through_item_id AS through, next_at AS nextAt, phase FROM run_continuations WHERE run_id = ?', runId);
	const saved = row();
	assert.equal(saved?.nextAt, f.now() + 5000);
	f.config.defaultModel = { provider: 'b', model: 'beta' };
	f.runtime.memberFolders.update(f.memberId, { prompt: '当前版本的规则', definition: { tools: ['shell'] } });
	f.runtime.messages.send(f.human.memberId, { kind: 'direct', memberId: f.memberId }, '晚到私聊');
	if (restart) { await f.reopen(); assert.deepEqual(row(), saved); }
	await immediate();
	f.advance(4999);
	t.mock.timers.tick(4999);
	assert.equal(f.requests.length, 1);
	f.advance(1);
	t.mock.timers.tick(1);
	await f.runtime.runs.idle();
	assert.deepEqual(f.requests.map(request => request.model), ['alpha', 'beta', 'beta']);
	assert.match(JSON.stringify(f.requests[1]?.input), /当前版本的规则.*原请求/);
	assert.doesNotMatch(JSON.stringify(f.requests[1]?.input), /晚到私聊/);
	assert.match(JSON.stringify(f.requests[2]?.input), /晚到私聊/);
	const [request] = readRunDiagnostics(f.runtime.db, f.memberId, runId, {}).requests;
	assert.deepEqual([request?.requestId, request?.provider, request?.model, request?.attemptCount], [first.requestId, 'b', 'beta', 2]);
	assert.deepEqual(request?.attempts.map(attempt => [attempt.attempt, attempt.provider, attempt.model]), [[1, 'a', 'alpha'], [2, 'b', 'beta']]);
	assert.deepEqual(f.runtime.runs.usage().groups.map(group => [group.provider, group.requests, group.inputTokens]), [['b', 2, 24]]);
});

test('时钟已越过等待时间且当前模型已移除，保留原请求及尝试数', async t => {
	const f = fixture(t);
	f.reply = () => { throw wait(10); };
	f.runtime.runs.start();
	f.input();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	const old = f.runtime.runs.activity(f.memberId)!.request!;
	f.advance(11_000);
	f.config.providers.length = 0;
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	const [run] = f.runtime.runs.list(f.memberId);
	assert.deepEqual([run?.status, run?.requestCount, run?.automaticRetries], ['failed', 1, 0]);
	const [request] = readRunDiagnostics(f.runtime.db, f.memberId, run!.runId, {}).requests;
	assert.equal(request?.requestId, old.requestId);
	assert.equal(request?.attemptCount, 1);
	assert.doesNotMatch(run?.error ?? '', /未确认上游结果/);
});

for (const action of ['retry', 'resume', 'message', 'none'] as const) test(`历史 Retry-After 不妨碍新机会：${action}`, async t => {
	const f = fixture(t);
	f.reply = () => { if (f.requests.length === 1) throw wait(120); return success; };
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const stopped = f.runtime.runs.stopReason(f.memberId)!;
	assert.equal(stopped.retryAfterAt, f.now() + 120_000);
	f.advance(10_000);
	if (action === 'retry') f.runtime.runs.retry(f.memberId, stopped.runId);
	if (action === 'resume') { f.runtime.runs.pause(f.memberId); f.runtime.runs.resume(f.memberId); }
	if (action === 'message') f.runtime.messages.send(f.human.memberId, { kind: 'direct', memberId: f.memberId }, '真正的新私聊');
	if (action === 'none') { f.advance(120_000); await f.reopen(); }
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, action === 'none' ? 1 : 2);
	assert.equal(f.runtime.runs.list(f.memberId).at(-1)?.runId, stopped.runId);
	if (action !== 'none') assert.deepEqual(status(f), ['completed', 'failed']);
});

const legacyFormats = [{ objectOnly: false }, { objectOnly: true }, { omitFormatFor: null }, { omitFormatFor: JSON.stringify(['a', 'alpha']) }];
for (const legacy of legacyFormats) test(`旧整理进度 ${JSON.stringify(legacy)} 重启续发不带格式参数`, async t => {
	const f = fixture(t);
	await seedCompaction(f);
	const before = f.requests.length;
	f.reply = () => { throw wait(8); };
	f.runtime.runs.optimize(f.memberId);
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	const saved = f.runtime.db.get<{ progress: string }>('SELECT progress FROM run_continuations WHERE member_id = ?', f.memberId)!;
	const progress = JSON.parse(f.secrets.decrypt(saved.progress)!);
	assert.ok(!('omitFormatFor' in progress) && !('objectOnly' in progress));
	Object.assign(progress, legacy);
	f.runtime.db.run('UPDATE run_continuations SET progress = ? WHERE member_id = ?', f.secrets.encrypt(JSON.stringify(progress)), f.memberId);
	f.reply = request => prune(request);
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, before + 2);
	assert.ok(f.requests.slice(before).every(r => isCompaction(r) && !('text' in requestBody(r))));
	assert.equal(f.runtime.runs.list(f.memberId)[0]?.status, 'completed');
});

test('旧版已决定格式降级、尚未续发就退出：只续发一次，保留原失败请求关联', async t => {
	const f = fixture(t);
	await seedCompaction(f);
	f.reply = () => { throw wait(8); };
	f.runtime.runs.optimize(f.memberId);
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	await f.reopen(false);
	// 用旧版格式拒绝后的检查点替换等待状态，模拟重启时已有一次失败的首问。
	const { db } = f.runtime;
	const saved = db.get<{ requestId: number; progress: string }>('SELECT request_id AS requestId, progress FROM run_continuations WHERE member_id = ?', f.memberId)!;
	const progress = JSON.parse(f.secrets.decrypt(saved.progress)!);
	progress.omitFormatFor = JSON.stringify(['a', 'alpha']);
	Object.assign(progress.requests[0], { status: 'failed', retries: ['格式不支持'], formatFallbackRequestIds: [saved.requestId], formatFallbackUsage: [{}] });
	db.run("UPDATE model_requests SET status = 'failed', ended_at = ? WHERE request_id = ?", f.now(), saved.requestId);
	db.run(`UPDATE run_continuations SET phase = 'optimization_prepare', request_id = NULL, next_at = NULL, retry_json = NULL,
		progress = ? WHERE member_id = ?`, f.secrets.encrypt(JSON.stringify(progress)), f.memberId);
	const before = f.requests.length;
	f.reply = request => prune(request);
	f.runtime.runs.start();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, before + 1);
	assert.ok(!('text' in requestBody(f.requests.at(-1)!)));
	const [run] = f.runtime.runs.list(f.memberId);
	assert.deepEqual([run?.status, run?.requestCount, run?.successfulRequests], ['completed', 2, 1]);
	const record = f.runtime.timeline.all(f.memberId).find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	assert.equal(record.optimization.requests.length, 1);
	const [first] = record.optimization.requests;
	assert.notEqual(first?.requestId, saved.requestId);
	assert.deepEqual(first?.formatFallbackRequestIds, [saved.requestId]);
	assert.deepEqual(first?.retries, ['格式不支持']);
});

test('整理等待重试，重启换模型后仍按提示词输出 JSON', async t => {
	const f = fixture(t);
	await seedCompaction(f);
	const before = f.requests.length;
	f.reply = () => { throw wait(8); };
	f.runtime.runs.optimize(f.memberId);
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	f.config.defaultModel = { provider: 'b', model: 'beta' };
	f.reply = request => prune(request);
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.deepEqual(f.requests.slice(before).map(r => r.model), ['alpha', 'beta']);
	assert.ok(f.requests.slice(before).every(r => isCompaction(r) && !('text' in requestBody(r))));
	assert.equal(f.runtime.runs.list(f.memberId)[0]?.status, 'completed');
});

for (const mode of ['first', 'second', 'before_request'] as const) test(`整理退避重启保留已提交的步骤：${mode}`, async t => {
	const f = fixture(t);
	const prune = (ids: readonly number[]): IModelResponse => {
		const output: IModelOutputItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ ops: [{ op: 'prune', ids }], memory: [] }) }] };
		return { output: [output], usage: undefined };
	};
	f.reply = () => ({ output: [], usage: undefined });
	f.runtime.runs.start();
	for (let index = 0; index < 20; index++) {
		f.input(`以前的讨论 ${index} ${'以前的讨论'.repeat(900)}`);
		await f.runtime.runs.idle();
	}
	const targets = f.runtime.timeline.all(f.memberId).filter(item => item.kind === 'user_input').slice(0, 4).map(item => item.contentNumber);
	const before = f.requests.length;
	const beforeRequest = mode === 'before_request';
	f.reply = request => {
		if (beforeRequest && !isCompaction(request)) return success;
		const index = f.requests.length - before;
		assert.ok(!('text' in requestBody(request)));
		if (index === 1 && mode === 'second') return prune([9999]);
		if (index === (mode === 'first' || beforeRequest ? 1 : 2)) throw wait(8);
		if (!beforeRequest) return prune(mode === 'second' ? [...targets, 9999] : targets);
		const input = request.input.flatMap(item => 'content' in item && Array.isArray(item.content) ? item.content.map(part => String(part?.text ?? '')) : []);
		const task = input.find(text => text.startsWith('[Context compaction task]')) ?? '';
		const boundary = Number(/Content numbered (\d+) and after/.exec(task)?.[1] ?? Infinity);
		const ids = input.flatMap(text => {
			const number = Number(/^\[content (\d+)\]/.exec(text)?.[1]);
			return number < boundary ? [number] : [];
		});
		return prune(ids.slice(0, 8));
	};
	if (beforeRequest) {
		f.config.providers[0]!.models[0]!.contextWindow = 80_000;
		f.input('原回复输入');
	} else f.runtime.runs.optimize(f.memberId);
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	const retry = f.runtime.runs.activity(f.memberId)!.request!;
	const saved = f.runtime.db.get<{ run_id: number; progress: string; next_at: number }>('SELECT run_id, progress, next_at FROM run_continuations WHERE request_id = ?', retry.requestId)!;
	assert.ok(saved.progress && !saved.progress.includes('9999'));
	f.runtime.timeline.appendExternalEvent(f.memberId, { source: 'test', meta: {}, text: '晚到事件' }, false);
	f.runtime.memberFolders.update(f.memberId, { prompt: '重启后的整理规则' });
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	const calls = f.requests.slice(before).filter(isCompaction);
	const records = f.runtime.timeline.all(f.memberId).flatMap(item => item.kind === 'optimization' ? [item.optimization] : []);
	const details = JSON.stringify(records.flatMap(record => record.requests.map(request => request.problems)));
	assert.equal(calls.length, mode === 'first' || beforeRequest ? 2 : 3, details);
	assert.match(JSON.stringify(calls.at(-1)?.input), /重启后的整理规则/);
	assert.doesNotMatch(JSON.stringify(calls.at(-1)?.input), /晚到事件/);
	if (mode === 'second') {
		assert.ok(JSON.stringify(calls.at(-1)?.input).includes(compactionPrompt.retryHead), '续发的是第二份方案请求');
		assert.deepEqual(records[0]!.requests[1]!.numberCorrections, [{ kind: 'missing', number: 9999 }]);
		assert.equal(f.runtime.timeline.all(f.memberId).filter(it => it.contextState === 'pruned').length, targets.length);
	}
	const run = f.runtime.runs.list(f.memberId)[0]!;
	assert.deepEqual([run.runId, run.status, run.requestCount, run.automaticRetries], [saved.run_id, 'completed', mode === 'first' ? 1 : 2, 1], `${run.error ?? ''} ${details}`);
	assert.equal(records.length, 1);
	assert.equal(f.runtime.db.get('SELECT 1 FROM run_continuations'), undefined);
});

test('等待第 4 次期间连续重启，按旧期限和新规则发送', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	t.mock.method(Math, 'random', () => 0);
	f.reply = () => { if (f.requests.length <= 3) throw wait(0); return success; };
	f.runtime.runs.start();
	f.input('原范围');
	for (const [attempt, delay] of [[1, 4000], [2, 8000], [3, 16_000]] as const) {
		await until(() => f.runtime.runs.activity(f.memberId)?.request?.attempt === attempt && !!f.runtime.runs.activity(f.memberId)?.request?.retry);
		if (attempt === 3) break;
		await immediate();
		f.advance(delay);
		t.mock.timers.tick(delay);
	}
	const state = () => f.runtime.db.get<{ run_id: number; request_id: number; through_item_id: number; next_at: number; retry_json: string }>('SELECT run_id, request_id, through_item_id, next_at, retry_json FROM run_continuations');
	const saved = state()!;
	f.runtime.memberFolders.update(f.memberId, { prompt: '新版运行规则', definition: { tools: ['shell'] } });
	f.runtime.messages.send(f.human.memberId, { kind: 'direct', memberId: f.memberId }, '越界私聊');
	for (let index = 0; index < 3; index++) {
		await f.reopen();
		await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
		assert.deepEqual(state(), saved);
		assert.equal(f.requests.length, 3);
	}
	await immediate();
	f.advance(15_999);
	t.mock.timers.tick(15_999);
	assert.equal(f.requests.length, 3);
	f.advance(1);
	t.mock.timers.tick(1);
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 5);
	assert.ok(JSON.stringify(f.requests[3]?.input).includes('新版运行规则'));
	assert.ok(!JSON.stringify(f.requests[3]?.input).includes('越界私聊'));
	assert.notDeepEqual(f.requests[3]?.tools, f.requests[2]?.tools);
	assert.ok(JSON.stringify(f.requests[4]?.input).includes('越界私聊'));
	const [request] = readRunDiagnostics(f.runtime.db, f.memberId, saved.run_id, {}).requests;
	assert.deepEqual([request?.requestId, request?.attemptCount], [saved.request_id, 4]);
	assert.deepEqual(request?.attempts.map(attempt => attempt.attempt), [1, 2, 3, 4]);
});

for (const expired of [false, true]) test(`空闲整理沿用原起点和一次机会：${expired ? '错过宽限' : '到期领取'}`, async t => {
	const f = fixture(t);
	f.runtime.memberFolders.setIdleCompaction(f.memberId, { enabled: true, tokens: 80_000, idleMinutes: 3 });
	f.reply = () => ({ output: [], usage: undefined });
	f.runtime.runs.start();
	for (let index = 0; index < 24; index++) {
		f.input(`历史 ${index} ${'以前的讨论'.repeat(1100)}`);
		await f.runtime.runs.idle();
	}
	const since = f.runtime.runs.idleCompaction(f.memberId).idleSince;
	assert.equal(since, f.now());
	const before = f.requests.length;
	f.advance(60_000);
	await f.reopen();
	assert.equal(f.runtime.runs.idleCompaction(f.memberId).idleSince, since);
	f.advance(expired ? 4 * 60_000 : 2 * 60_000);
	f.reply = () => { throw quota(); };
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, before + Number(!expired));
	const spent = f.runtime.runs.idleCompaction(f.memberId);
	assert.equal(spent.chance, false);
	assert.equal(spent.outcome?.kind, expired ? 'skipped' : 'compacted');
	f.advance(60_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.deepEqual(f.runtime.runs.idleCompaction(f.memberId), spent);
	assert.equal(f.requests.length, before + Number(!expired));
});

test('静默积压按领取边界累计，修改窗口和重启不重放已检查的积压', async t => {
	const f = fixture(t);
	const model = f.config.providers[0]!.models[0]!;
	model.contextWindow = 50_000;
	const chat = () => f.runtime.timeline.appendExternalEvent(f.memberId, { source: 'test', meta: {}, text: '静默讨论'.repeat(500) }, false);
	f.runtime.runs.start();
	for (let index = 0; index < 30 && f.requests.length === 0; index++) { chat(); await f.runtime.runs.idle(); }
	assert.equal(f.requests.length, 1);
	const original = f.state().consumed;
	assert.ok(original > 0);
	model.contextWindow = 40_000;
	await f.reopen();
	f.runtime.timeline.appendChangeNotice(f.memberId, { text: '当前配置', brief: '说明' });
	chat();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	assert.equal(f.state().consumed, original);
	for (let index = 0; index < 30 && f.requests.length === 1; index++) { chat(); await f.runtime.runs.idle(); }
	assert.equal(f.requests.length, 2);
	assert.ok(f.state().consumed > original);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 2);
});

test('必要图片丢失时恢复等待按准备失败结束', async t => {
	const f = fixture(t);
	const img = f.runtime.attachments.save('fixture.png', Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
	f.reply = () => { throw wait(8); };
	f.runtime.runs.start();
	f.runtime.timeline.appendUserInput(f.memberId, { text: '含图', attachmentIds: [img.attachmentId] });
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	rmSync(img.path);
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	const [run] = f.runtime.runs.list(f.memberId);
	assert.equal(f.requests.length, 1);
	assert.deepEqual([run?.status, run?.requestCount, run?.automaticRetries], ['failed', 1, 0]);
	assert.match(run?.error ?? '', /无法读取重试所需的图片资源/);
});

test('暂停撤销原等待，收尾期间真恢复一次并保留成员预约', async t => {
	const f = fixture(t);
	f.reply = () => { if (f.requests.length === 1) throw quota(); if (f.requests.length === 2) throw wait(60); return success; };
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const plan = f.runtime.runs.setScheduledRetry(f.memberId, 60, null).scheduledRetry;
	f.runtime.runs.retry(f.memberId);
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	f.runtime.runs.pause(f.memberId);
	f.runtime.runs.resume(f.memberId);
	f.runtime.runs.resume(f.memberId);
	await f.runtime.runs.idle();
	assert.deepEqual(status(f), ['completed', 'stopped', 'failed']);
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(f.memberId) }, plan);
	assert.equal(f.requests.length, 3);
	f.advance(60_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 3);
});

test('503 耗尽五次并完成更新确认后重启，旧批只保留一次失败', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	t.mock.method(Math, 'random', () => 0);
	f.reply = () => { throw wait(0); };
	f.runtime.runs.start();
	f.input();
	for (const [attempt, delay] of [[1, 4000], [2, 8000], [3, 16_000], [4, 32_000]] as const) {
		await until(() => f.runtime.runs.activity(f.memberId)?.request?.attempt === attempt && !!f.runtime.runs.activity(f.memberId)?.request?.retry);
		await immediate();
		f.advance(delay);
		t.mock.timers.tick(delay);
	}
	await f.runtime.runs.idle();
	const original = f.runtime.runs.list(f.memberId)[0]!;
	assert.equal(original.automaticRetries, 4);
	assert.equal(f.requests.length, 5);
	f.runtime.runs.beginRestartBarrier('fixture');
	assert.equal(f.runtime.runs.confirmRestartBarrier('fixture'), true);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 5);
	assert.deepEqual(f.runtime.runs.list(f.memberId), [original]);
});

test('退避进入下一类别时累计尝试数，耗尽重启不重放', async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	t.mock.method(Math, 'random', () => 0);
	f.reply = () => { if (f.requests.length === 1) throw wait(5); throw new ModelError('http_429', 'fixture', { source: 'sdk.http', httpStatus: 429 }); };
	f.runtime.runs.start();
	f.input();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	await immediate();
	f.advance(5000);
	t.mock.timers.tick(5000);
	await f.runtime.runs.idle();
	const [run] = f.runtime.runs.list(f.memberId);
	const [request] = readRunDiagnostics(f.runtime.db, f.memberId, run!.runId, {}).requests;
	assert.deepEqual(request?.attempts.map(attempt => attempt.decision?.reason), ['retry', 'exhausted']);
	await f.reopen();
	assert.equal(f.requests.length, 2);
	assert.deepEqual(status(f), ['failed']);
});

for (const action of ['message', 'retry', 'resume', 'barrier'] as const) test(`预约与同轮机会合并：${action}`, async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const id = f.runtime.runs.stopReason(f.memberId)!.runId;
	f.runtime.runs.setScheduledRetry(f.memberId, 1, null);
	const other = addAi(f.runtime, '其他成员');
	f.runtime.timeline.appendUserInput(other.memberId, { text: '其他成员预约' });
	await f.runtime.runs.idle();
	const untouched = f.runtime.runs.setScheduledRetry(other.memberId, 3, null).scheduledRetry;
	if (action === 'barrier') f.runtime.runs.beginRestartBarrier('fixture');
	if (action === 'resume') f.runtime.runs.pause(f.memberId);
	f.advance(60_000);
	if (action === 'message' || action === 'barrier') f.runtime.messages.send(f.human.memberId, { kind: 'direct', memberId: f.memberId }, '合并的私聊');
	if (action === 'retry') f.runtime.runs.retry(f.memberId, id);
	if (action === 'resume') f.runtime.runs.resume(f.memberId);
	if (action === 'barrier') {
		f.runtime.runs.checkScheduledRetries();
		assert.equal(f.requests.length, 2);
		assert.ok(f.runtime.runs.scheduledRetry(f.memberId));
		f.runtime.runs.cancelRestartBarrier();
	}
	f.runtime.runs.checkScheduledRetries();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 3);
	assert.equal(f.runtime.runs.list(f.memberId).length, 2);
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(other.memberId) }, untouched);
});

test('预约跟随成员，成功和再次失败不撤销，离线到期只检查一次', async t => {
	const f = fixture(t);
	f.reply = () => { if (f.requests.length === 2) return success; throw quota(); };
	f.runtime.runs.start();
	f.input('首次失败');
	await f.runtime.runs.idle();
	const firstId = f.runtime.runs.stopReason(f.memberId)?.runId;
	const plan = f.runtime.runs.setScheduledRetry(f.memberId, 60, null).scheduledRetry;
	f.advance(10_000);
	f.runtime.runs.retry(f.memberId, firstId);
	await f.runtime.runs.idle();
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(f.memberId) }, plan);
	f.input('再次失败');
	await f.runtime.runs.idle();
	assert.throws(() => f.runtime.runs.retry(f.memberId, firstId), /已变更/);
	f.advance(60 * 60_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 4);
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	assert.equal(f.runtime.db.get<{ start_reason: string }>('SELECT start_reason FROM runs ORDER BY run_id DESC LIMIT 1')?.start_reason, 'scheduled_retry');
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 4);
});

for (const state of ['paused', 'idle', 'calling', 'waiting'] as const) test(`到期时${state}只消费预约`, async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	f.runtime.runs.setScheduledRetry(f.memberId, 1, null);
	let complete = () => {};
	if (state === 'paused') f.runtime.runs.pause(f.memberId);
	else {
		f.reply = () => {
			if (state === 'calling') return new Promise(resolve => { complete = () => resolve(success); });
			if (state === 'waiting' && f.requests.length === 2) throw wait(60);
			return success;
		};
		f.runtime.runs.retry(f.memberId);
		if (state === 'waiting') await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
		else if (state === 'calling') await until(() => f.requests.length === 2);
		else await f.runtime.runs.idle();
	}
	const items = f.runtime.timeline.all(f.memberId).length;
	const calls = f.requests.length;
	f.advance(60_000);
	f.runtime.runs.checkScheduledRetries();
	f.runtime.runs.checkScheduledRetries();
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	assert.equal(f.runtime.timeline.all(f.memberId).length, items);
	assert.equal(f.requests.length, calls);
	if (state === 'waiting') f.runtime.runs.pause(f.memberId);
	complete();
	await f.runtime.runs.idle();
});

for (const state of ['approval', 'tool', 'files'] as const) test(`到期时${state}只消费预约`, async t => {
	let executions = 0;
	let release = () => {};
	const f = fixture(t, [{ name: 'fixture_tool', description: '合成工具', parameters: { type: 'object' },
		...(state === 'approval' && { defaultPolicy: 'ask' as const }),
		execute(_context) { executions++; return new Promise<string>(resolve => { release = () => resolve('完成'); }); },
	}]);
	const { runtime, memberId } = f;
	runtime.runs.start();
	f.input();
	await runtime.runs.idle();
	runtime.runs.setScheduledRetry(memberId, 1, null);
	let unblock: (() => void) | undefined;
	if (state === 'files') {
		const blocked = t.mock.method(runtime.memberFiles, 'isBlocked', () => true);
		unblock = () => blocked.mock.restore();
	} else {
		if (state === 'approval') runtime.memberFolders.update(memberId, { definition: { tools: ['fixture_tool'] } });
		f.reply = () => f.requests.length === 2 ? { ...success, output: [{ type: 'function_call', call_id: 'fixture', name: 'fixture_tool', arguments: '{}' }] } : success;
		runtime.runs.retry(memberId);
		await until(() => state === 'approval' ? runtime.approvals.hasPending(memberId) : executions === 1);
	}
	try {
		const before = runtime.timeline.all(memberId).length;
		const calls = f.requests.length;
		f.advance(60_000);
		runtime.runs.checkScheduledRetries();
		assert.equal(runtime.runs.scheduledRetry(memberId), null);
		assert.equal(f.requests.length, calls);
		assert.equal(runtime.timeline.all(memberId).length, before);
	} finally {
		if (state === 'approval') runtime.runs.pause(memberId);
		release();
		unblock?.();
	}
	await runtime.runs.idle();
	assert.equal(executions, state === 'tool' ? 1 : 0);
	assert.equal(runtime.runs.list(memberId).length, state === 'files' ? 1 : 2);
});

for (const expired of [false, true]) test(`预约与整理冷却共用资格：${expired ? '同时到期' : '仍在冷却'}`, async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const stop = f.runtime.runs.stopReason(f.memberId)!;
	const plan = f.runtime.runs.setScheduledRetry(f.memberId, expired ? 7 : 6, null).scheduledRetry;
	f.runtime.timeline.appendOptimization(f.memberId, { runId: stop.runId, trigger: 'before_request', status: 'failed', error: '合成整理失败',
		startedAt: f.now(), endedAt: f.now(), estimate: { before: 100, after: null }, requests: [],
		schedule: { until: f.now() + 7 * 60_000, blocksReplies: true, blockedThrough: f.state().consumed, blockedRunId: stop.runId },
	});
	f.advance(plan.dueAt - f.now());
	await f.reopen();
	await f.runtime.runs.idle();
	f.runtime.runs.checkScheduledRetries();
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	assert.equal(f.requests.length, expired ? 2 : 1);
	assert.equal(f.runtime.runs.list(f.memberId).length, expired ? 2 : 1);
	if (expired) assert.equal(f.runtime.db.get<{ start_reason: string }>('SELECT start_reason FROM runs ORDER BY run_id DESC LIMIT 1')?.start_reason, 'scheduled_retry');
});

test('预约接受超长延时，时钟回拨不消费，前跳一次消费', async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const plan = f.runtime.runs.setScheduledRetry(f.memberId, 150_000, null).scheduledRetry;
	f.advance(-60_000);
	f.runtime.runs.checkScheduledRetries();
	await f.reopen();
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(f.memberId) }, plan);
	f.advance(150_001 * 60_000);
	f.runtime.runs.checkScheduledRetries();
	await f.runtime.runs.idle();
	f.runtime.runs.checkScheduledRetries();
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	assert.equal(f.requests.length, 2);
});

test('启动补写尝试明细失败时仍如实中断请求', async t => {
	const f = fixture(t);
	f.reply = (_request, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
	f.runtime.runs.start();
	f.input();
	await until(() => f.requests.length === 1);
	f.runtime.db.run("CREATE TRIGGER fixture_diagnostic BEFORE INSERT ON model_request_attempts BEGIN SELECT RAISE(ABORT,'synthetic diagnostic fault'); END");
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	const stop = f.runtime.runs.stopReason(f.memberId)!;
	assert.match(stop.error, /未确认上游结果/);
	const [request] = readRunDiagnostics(f.runtime.db, f.memberId, stop.runId, {}).requests;
	assert.deepEqual([request?.attemptCount, request?.attempts.length], [1, 0]);
});

test('不一致的恢复决定会中断，保留已确认的尝试', async t => {
	const f = fixture(t);
	f.reply = () => { throw wait(8); };
	f.runtime.runs.start();
	f.input();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	const old = f.runtime.runs.activity(f.memberId)!.request!.requestId;
	f.runtime.db.run('UPDATE run_continuations SET next_at = next_at + 1 WHERE request_id = ?', old);
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	const stop = f.runtime.runs.stopReason(f.memberId)!;
	assert.equal(stop.status, 'interrupted');
	assert.equal(f.runtime.db.get<{ stop_reason: string }>('SELECT stop_reason FROM runs WHERE run_id = ?', stop.runId)?.stop_reason, 'recovery_incomplete');
	const [request] = readRunDiagnostics(f.runtime.db, f.memberId, stop.runId, {}).requests;
	assert.deepEqual([request?.requestId, request?.attemptCount, request?.attempts[0]?.status], [old, 1, 'failed']);
});

test('必要写入回滚后未发出请求，重启接管同一登记', async t => {
	const f = fixture(t);
	f.reply = () => success;
	f.runtime.runs.start();
	f.runtime.db.run(`CREATE TRIGGER fixture_call BEFORE UPDATE OF phase ON run_continuations
		WHEN NEW.phase = 'calling' BEGIN SELECT RAISE(ABORT,'synthetic calling rollback'); END`);
	f.input();
	await f.runtime.runs.idle();
	const [stopped] = f.runtime.runs.list(f.memberId);
	assert.equal(f.requests.length, 0);
	assert.equal(stopped?.status, 'running');
	assert.equal(f.runtime.runs.stopReason(f.memberId)?.status, 'interrupted');
	assert.equal(f.runtime.db.get<{ phase: string }>('SELECT phase FROM run_continuations')?.phase, 'request');
	f.runtime.db.run('DROP TRIGGER fixture_call');
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	const [completed] = f.runtime.runs.list(f.memberId);
	assert.deepEqual([completed?.runId, completed?.status, completed?.requestCount], [stopped?.runId, 'completed', 1]);
});

test('预约改期、取消、屏障和回滚共用版本与领取事务', async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.input();
	await f.runtime.runs.idle();
	const first = f.runtime.runs.setScheduledRetry(f.memberId, 1, null).scheduledRetry;
	const latest = f.runtime.runs.setScheduledRetry(f.memberId, 2, first.revision).scheduledRetry;
	assert.throws(() => f.runtime.runs.cancelScheduledRetry(f.memberId, first.revision), /已变更/);
	assert.throws(() => f.runtime.runs.setScheduledRetry(f.memberId, 1, first.revision), /已变更/);
	assert.throws(() => f.runtime.runs.setScheduledRetry(f.memberId, Number.MAX_SAFE_INTEGER, latest.revision), /正整数/);
	f.advance(60_000);
	f.runtime.runs.checkScheduledRetries();
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(f.memberId) }, latest);
	f.runtime.runs.beginRestartBarrier('fixture');
	f.advance(60_000);
	f.runtime.runs.checkScheduledRetries();
	assert.equal(f.requests.length, 1);
	f.runtime.db.run("CREATE TRIGGER fixture_rollback BEFORE INSERT ON run_continuations BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END");
	const errors = t.mock.method(console, 'error', () => undefined);
	assert.doesNotThrow(() => f.runtime.runs.cancelRestartBarrier());
	assert.equal(errors.mock.callCount(), 1);
	assert.throws(() => f.runtime.runs.retry(f.memberId), /synthetic rollback/);
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(f.memberId) }, latest);
	assert.equal(f.runtime.runs.list(f.memberId).length, 1);
	f.runtime.db.run('DROP TRIGGER fixture_rollback');
	f.runtime.runs.checkScheduledRetries();
	assert.equal(f.requests.length, 1);
	// 主动重试在后台重新检查之前也可以领取原预约。
	f.runtime.runs.retry(f.memberId);
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 2);
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	const replacement = f.runtime.runs.setScheduledRetry(f.memberId, 1, null).scheduledRetry;
	f.runtime.memberFolders.remove(f.memberId);
	f.runtime.restoreMember(f.memberId);
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
	assert.doesNotThrow(() => f.runtime.runs.cancelScheduledRetry(f.memberId, replacement.revision));
	f.runtime.memberFolders.remove(f.memberId);
	await f.runtime.purgeMember(f.memberId);
	assert.equal(f.runtime.db.all('PRAGMA foreign_key_check').length, 0);
});

for (const mode of ['request', 'waiting', 'optimization_prepare'] as const) test(`整理阶段缺少进度时明确停止：${mode}`, async t => {
	const f = fixture(t);
	await seedCompaction(f);
	f.config.providers[0]!.models[0]!.contextWindow = 80_000;
	const before = f.requests.length;
	if (mode === 'request') {
		f.runtime.db.run(`CREATE TRIGGER fixture_checkpoint BEFORE UPDATE OF phase ON run_continuations
			WHEN NEW.phase = 'calling' BEGIN SELECT RAISE(ABORT,'synthetic checkpoint fault'); END`);
	}
	if (mode === 'optimization_prepare') {
		f.runtime.db.run(`CREATE TRIGGER fixture_requestion BEFORE INSERT ON model_requests
			WHEN NEW.kind = 'optimization' AND (SELECT phase FROM run_continuations WHERE run_id = NEW.run_id) = 'optimization_prepare'
			BEGIN SELECT RAISE(ABORT,'synthetic re-question fault'); END`);
	}
	f.reply = () => {
		if (mode === 'optimization_prepare') return { output: [], usage: undefined };
		throw wait(8);
	};
	f.input('应保留的输入');
	if (mode === 'waiting') await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	else await f.runtime.runs.idle();
	assert.equal(f.runtime.db.get<{ phase: string }>('SELECT phase FROM run_continuations')?.phase, mode);
	const sent = f.requests.length;
	assert.equal(sent - before, mode === 'request' ? 0 : 1);
	f.runtime.db.run('UPDATE run_continuations SET progress = NULL');
	f.reply = () => success;
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, sent);
	assert.equal(f.runtime.runs.stopReason(f.memberId)?.status, 'interrupted');
	assert.equal(f.runtime.runs.retryEligibility(f.memberId).canRetry, true);
});

for (const reboot of [false, true]) test(`尝试序号和次数上限均须有等待凭证：重启 ${reboot}`, async t => {
	const f = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	f.reply = () => { throw wait(8); };
	f.runtime.runs.start();
	f.input();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	f.runtime.db.run('UPDATE model_requests SET attempt_count = ?', reboot ? 5 : 2);
	if (reboot) f.runtime.db.run("UPDATE run_continuations SET retry_json = json_set(retry_json, '$.attempt', 5, '$.decision.maxRetries', 6)");
	f.reply = () => success;
	f.advance(10_000);
	if (reboot) await f.reopen();
	else t.mock.timers.tick(10_000);
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 1);
	assert.equal(f.runtime.runs.stopReason(f.memberId)?.status, 'interrupted');
});

for (const outcome of ['success', 'failure', 'unknown'] as const) test(`重启补记任务中断后保留原回复状态：${outcome}`, async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.reply = () => success;
	f.input('后台任务起因');
	await f.runtime.runs.idle();
	const [previous] = f.runtime.runs.list(f.memberId);
	const taskId = 'B_FIXTURE';
	f.runtime.db.run(`INSERT INTO tasks (task_id, member_id, run_id, call_id, tool_name, arguments_json, status, started_at)
		VALUES (?, ?, ?, 'fixture', 'shell', '{}', 'running', ?)`, taskId, f.memberId, previous!.runId, f.now());
	f.reply = (_request, signal) => {
		if (outcome === 'unknown') return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
		throw wait(8);
	};
	f.input('独立的回复输入');
	await until(() => outcome === 'unknown' ? f.requests.length === 2 : !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	f.reply = () => { if (outcome === 'failure') throw quota(); return success; };
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	const items = f.runtime.timeline.all(f.memberId).filter(item => item.kind === 'task_result');
	assert.equal(items.length, 1);
	assert.equal(items[0]!.wakes, outcome === 'success');
	assert.deepEqual(f.requests.map(request => JSON.stringify(request.input).includes(taskId)),
		outcome === 'success' ? [false, false, false, true] : outcome === 'failure' ? [false, false, false] : [false, false]);
	assert.equal(f.runtime.runs.stopReason(f.memberId)?.status, outcome === 'success' ? undefined : outcome === 'failure' ? 'failed' : 'interrupted');
});

for (const reboot of [false, true]) test(`失败通知按回复运行去重：重启 ${reboot}`, async t => {
	const f = fixture(t);
	await seedCompaction(f);
	const notices = () => f.runtime.notifications.since(0).filter(notification => notification.kind === 'failure');
	f.reply = () => { throw quota(); };
	f.input();
	await f.runtime.runs.idle();
	assert.equal(notices().length, 1);
	const failed = f.runtime.runs.stopReason(f.memberId)!.runId;
	if (reboot) {
		f.runtime.runs.pause(f.memberId);
		f.runtime.memberFolders.remove(f.memberId);
		await f.reopen();
	}
	if (!reboot) f.runtime.memberFolders.remove(f.memberId);
	f.runtime.restoreMember(f.memberId);
	if (reboot) f.runtime.members.setPaused(f.memberId, false);
	f.reply = request => prune(request, 1);
	f.runtime.runs.optimize(f.memberId);
	await f.runtime.runs.idle();
	assert.equal(f.runtime.runs.stopReason(f.memberId)?.runId, failed);
	assert.equal(notices().length, reboot ? 0 : 1);
	f.reply = () => { throw quota(); };
	f.runtime.runs.retry(f.memberId, failed);
	await f.runtime.runs.idle();
	assert.notEqual(f.runtime.runs.stopReason(f.memberId)?.runId, failed);
	assert.equal(notices().length, reboot ? 1 : 2);
});

for (const mode of ['same-process', 'reopened', 'returned'] as const) test(`整理记录归属于实际返回的模型：${mode}`, async t => {
	const f = fixture(t);
	await seedCompaction(f);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	const { memberId } = f;
	const before = f.requests.length;
	f.runtime.memberFolders.update(memberId, { definition: { compactionModel: { mode: 'custom', provider: 'a', model: 'alpha', reasoning: 'low' } } });
	f.reply = () => { throw wait(8); };
	f.runtime.runs.optimize(memberId);
	await until(() => !!f.runtime.runs.activity(memberId)?.request?.retry);
	f.runtime.memberFolders.update(memberId, { definition: { compactionModel: { mode: 'custom', provider: 'b', model: 'beta', reasoning: 'medium' } } });
	f.reply = request => prune(request);
	if (mode === 'returned') {
		f.runtime.db.run("CREATE TRIGGER fixture_apply BEFORE INSERT ON timeline_items WHEN NEW.kind = 'optimization' BEGIN SELECT RAISE(ABORT,'synthetic apply fault'); END");
	}
	f.advance(10_000);
	if (mode === 'reopened') await f.reopen();
	else t.mock.timers.tick(10_000);
	await f.runtime.runs.idle();
	if (mode === 'returned') {
		assert.equal(f.runtime.db.get<{ phase: string }>('SELECT phase FROM run_continuations')?.phase, 'optimization_returned');
		f.runtime.db.run('DROP TRIGGER fixture_apply');
		f.config.providers.pop();
		await f.reopen();
		await f.runtime.runs.idle();
	}
	assert.deepEqual(f.requests.slice(before).map(request => [request.model, request.reasoningEffort]), [['alpha', 'low'], ['beta', 'medium']]);
	const record = f.runtime.timeline.all(memberId).find(item => item.kind === 'optimization')?.optimization;
	assert.equal(record?.status, 'completed');
	assert.deepEqual(record?.compactionModel, { provider: 'b', model: 'beta', reasoning: 'medium', source: 'custom' });
	assert.equal(record?.conversationCalibration?.provider, 'a');
	const [run] = f.runtime.runs.list(memberId);
	const [request] = readRunDiagnostics(f.runtime.db, memberId, run!.runId, {}).requests;
	assert.deepEqual(request?.attempts.map(item => item.provider), ['a', 'b']);
});

for (const fallback of [false, true]) test(`跨模型重问使用实际候选归属：回退 ${fallback}`, async t => {
	const f = fixture(t);
	f.config.providers[0]!.models[0]!.contextWindow = 100_000;
	f.runtime.runs.start();
	f.reply = () => ({ output: [], usage: undefined });
	const batch = () => {
		f.runtime.runs.pause(f.memberId);
		for (let index = 0; index < 22; index++) f.input(`旧讨论 ${index} ${'讨论'.repeat(1000)}`);
		f.runtime.runs.resume(f.memberId);
	};
	batch();
	await f.runtime.runs.idle();
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	let calls = 0;
	f.reply = request => {
		if (!isCompaction(request)) return success;
		if (++calls === 2) throw wait(8);
		if (calls === 1) {
			const output: IModelOutputItem = { type: 'reasoning', encrypted_content: 'fixture_reasoning_ciphertext', summary: [{ type: 'summary_text', text: '可回放摘要' }] };
			return { output: [output, ...prune(request, 1).output], usage: undefined };
		}
		return fallback ? { output: [], usage: undefined } : prune(request, 12);
	};
	batch();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	f.runtime.memberFolders.update(f.memberId, { definition: { compactionModel: { mode: 'custom', provider: 'b', model: 'beta', reasoning: 'medium' } } });
	f.advance(10_000);
	t.mock.timers.tick(10_000);
	await f.runtime.runs.idle();
	const packets = f.requests.filter(isCompaction);
	assert.deepEqual(packets.slice(0, 3).map(request => request.model), ['alpha', 'alpha', 'beta']);
	assert.match(JSON.stringify(packets[1]!.input), /fixture_reasoning_ciphertext/);
	assert.doesNotMatch(JSON.stringify(packets[2]!.input), /fixture_reasoning_ciphertext/);
	assert.match(JSON.stringify(packets[2]!.input), /可回放摘要/);
	const record = f.runtime.timeline.all(f.memberId).find(item => item.kind === 'optimization')?.optimization;
	assert.equal(record?.status, 'completed');
	assert.equal(record?.appliedRequestId, record?.requests[fallback ? 0 : 1]?.requestId);
	assert.equal(record?.compactionModel?.provider, fallback ? 'a' : 'b');
});

for (const reboot of [false, true]) test(`连压预算覆盖已提交的前一轮：重启 ${reboot}`, async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.config.providers[0]!.models[0]!.contextWindow = 100_000;
	f.reply = () => ({ output: [], usage: undefined });
	const batch = () => {
		f.runtime.runs.pause(f.memberId);
		for (let index = 0; index < 22; index++) f.input(`讨论 ${index} ${'讨论'.repeat(1000)}`);
		f.runtime.runs.resume(f.memberId);
	};
	batch();
	await f.runtime.runs.idle();
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	const forceThreshold = () => {
		const { optimizer } = f.runtime.runs as unknown as { optimizer: Optimizer };
		const measure = optimizer.measured.bind(optimizer);
		t.mock.method(optimizer, 'measured', (...args: Parameters<typeof measure>) => ({ ...measure(...args), tokens: 70_000 }));
	};
	forceThreshold();
	let packets = 0;
	f.reply = request => {
		if (!isCompaction(request)) return success;
		if (++packets === 2) throw wait(8);
		return prune(request);
	};
	batch();
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	f.advance(10_000);
	if (reboot) {
		await f.reopen(false);
		forceThreshold();
		f.runtime.runs.start();
	} else t.mock.timers.tick(10_000);
	await f.runtime.runs.idle();
	const records = f.runtime.timeline.all(f.memberId).filter(item => item.kind === 'optimization');
	assert.equal(records.length, 3);
	assert.equal(packets, 4);
	assert.match(f.runtime.runs.stopReason(f.memberId)?.error ?? '', /已连续整理 3 轮/);
});

for (const mode of ['online', 'startup', 'cancel-barrier', 'expired-barrier'] as const) test(`预约写入故障按预约退避，其他成员到期照常检查：${mode}`, async t => {
	const f = fixture(t);
	// 固定成员扫描顺序，让受故障影响的成员先被检查。
	const other = addAi(f.runtime, '另一个预约');
	f.runtime.db.run('UPDATE members SET created_at = created_at + 1000 WHERE member_id = ?', other.memberId);
	f.runtime.runs.start();
	f.input();
	f.runtime.timeline.appendUserInput(other.memberId, { text: '另一个预约' });
	await f.runtime.runs.idle();
	const old = f.runtime.runs.setScheduledRetry(f.memberId, 1, null).scheduledRetry;
	f.runtime.runs.setScheduledRetry(other.memberId, 1, null);
	f.runtime.db.run(`CREATE TRIGGER fixture_appointment BEFORE INSERT ON run_continuations WHEN NEW.member_id = '${f.memberId}'
		BEGIN SELECT RAISE(ABORT,'synthetic appointment fault'); END`);
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	const errors = t.mock.method(console, 'error', () => undefined);
	if (mode === 'cancel-barrier' || mode === 'expired-barrier') f.runtime.runs.beginRestartBarrier('fixture', 60_001);
	f.advance(60_002);
	if (mode === 'startup') await f.reopen();
	else if (mode === 'cancel-barrier') f.runtime.runs.cancelRestartBarrier();
	else if (mode === 'expired-barrier') t.mock.timers.tick(60_002);
	else f.runtime.runs.checkScheduledRetries();
	await f.runtime.runs.idle();
	assert.equal(errors.mock.callCount(), 1);
	assert.equal(f.requests.length, 3);
	assert.equal(f.runtime.runs.list(f.memberId).length, 1);
	assert.equal(f.runtime.runs.list(other.memberId).length, 2);
	assert.equal(f.runtime.runs.scheduledRetry(other.memberId), null);
	assert.deepEqual({ ...f.runtime.runs.scheduledRetry(f.memberId) }, old);
	for (let index = 0; index < 40; index++) {
		f.advance(25);
		t.mock.timers.tick(25);
	}
	assert.equal(errors.mock.callCount(), 1);
	f.runtime.db.run('DROP TRIGGER fixture_appointment');
	f.advance(59_000);
	t.mock.timers.tick(59_000);
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, 4);
	assert.equal(f.runtime.runs.scheduledRetry(f.memberId), null);
});

for (const mode of ['first', 'reprice', 'second'] as const) for (const reboot of [false, true]) {
	test(`等待后按当前配置重验原整理范围：${mode}，重启 ${reboot}`, async t => {
		const f = fixture(t);
		await seedCompaction(f);
		const model = f.config.providers[0]!.models[0]!;
		model.contextWindow = 100_000;
		t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
		const before = f.requests.length;
		f.reply = () => {
			if (f.requests.length === before + 1 && mode === 'second') {
				return { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ops":[{"op":"prune","ids":[999995]}],"memory":[]}' }] }], usage: undefined };
			}
			throw wait(8);
		};
		f.runtime.runs.optimize(f.memberId);
		await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
		const { requestId, retry } = f.runtime.runs.activity(f.memberId)!.request!;
		const checkpoint = () => f.runtime.db.get<{ runId: number; through: number; attempts: number; estimate: number; started: number; status: string }>(`SELECT
			run_id AS runId, seen_through_item_id AS through, attempt_count AS attempts, estimated_input_tokens AS estimate,
			attempt_started_at AS started, status FROM model_requests WHERE request_id = ?`, requestId)!;
		const original = checkpoint();
		assert.ok(original.estimate > 56_000 && original.estimate < 70_000);
		const oldPacket = f.requests.at(-1)!;
		const count = f.requests.length;
		f.runtime.timeline.appendExternalEvent(f.memberId, { source: 'test', meta: {}, text: '晚到不得进入原整理', }, false);
		f.reply = request => prune(request);
		f.advance(10_000);
		if (reboot) await f.reopen(false);
		if (mode === 'reprice' || mode === 'second') {
			const { optimizer } = f.runtime.runs as unknown as { optimizer: { inputTokens(): number } };
			// 第二份测试将预算推到放不下原重问反馈，验证已选方式仍保留。
			t.mock.method(optimizer, 'inputTokens', () => mode === 'second' ? 99_999 : 82_100);
		} else model.contextWindow = 70_000;
		if (reboot) f.runtime.runs.start();
		else t.mock.timers.tick(10_000);
		await f.runtime.runs.idle();
		const current = checkpoint();
		if (mode === 'first') {
			assert.equal(f.requests.length, count);
			assert.equal(current.attempts, 1);
			assert.equal(current.status, 'failed');
			assert.equal(f.runtime.timeline.all(f.memberId).at(-1)?.kind, 'optimization');
			return;
		}
		assert.equal(f.requests.length, count + 1);
		assert.deepEqual([current.runId, current.through, current.attempts, current.status], [original.runId, original.through, 2, 'completed']);
		assert.ok(current.started >= retry!.at);
		const packet = f.requests.at(-1)!;
		assert.ok([oldPacket, packet].every(r => isCompaction(r) && !('text' in requestBody(r))));
		assert.doesNotMatch(JSON.stringify(packet.input), /晚到不得进入原整理/);
		if (mode === 'second') assert.match(JSON.stringify(packet.input), /999995/);
	});
}

for (const change of ['cancel', 'reschedule', 'no-message'] as const) test(`故障期间改动预约后复查独立唤醒：${change}`, async t => {
	const f = fixture(t);
	f.runtime.runs.start();
	f.input('上次失败');
	await f.runtime.runs.idle();
	t.mock.timers.enable({ apis: ['setTimeout'], now: f.now() });
	const original = f.runtime.runs.setScheduledRetry(f.memberId, 1, null).scheduledRetry;
	const errors = t.mock.method(console, 'error', () => undefined);
	f.runtime.db.run("CREATE TRIGGER fixture_claim BEFORE INSERT ON run_continuations BEGIN SELECT RAISE(ABORT,'synthetic fault'); END");
	f.advance(60_010);
	f.runtime.runs.checkScheduledRetries();
	if (change !== 'no-message') {
		f.input('真实新输入');
		assert.equal(f.runtime.timeline.hasUnconsumedWake(f.memberId), true);
	}
	if (change === 'reschedule') f.runtime.runs.setScheduledRetry(f.memberId, 120, original.revision);
	else f.runtime.runs.cancelScheduledRetry(f.memberId, original.revision);
	f.runtime.db.run('DROP TRIGGER fixture_claim');
	f.reply = () => success;
	f.advance(60_000);
	t.mock.timers.tick(60_000);
	await f.runtime.runs.idle();
	assert.equal(errors.mock.callCount(), 1);
	assert.equal(f.requests.length, change === 'no-message' ? 1 : 2);
	assert.equal(f.runtime.timeline.hasUnconsumedWake(f.memberId), false);
	assert.equal(!!f.runtime.runs.scheduledRetry(f.memberId), change === 'reschedule');
	if (change !== 'no-message') assert.match(JSON.stringify(f.requests.at(-1)!.input), /真实新输入/);
});

for (const missing of ['model', 'image'] as const) test(`重建已登记的整理时仍需有效依赖：${missing}`, async t => {
	const f = fixture(t);
	await seedCompaction(f);
	f.reply = () => ({ output: [], usage: undefined });
	const img = f.runtime.attachments.save('fixture.png', Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
	f.runtime.timeline.appendUserInput(f.memberId, { text: '整理范围内的图片', attachmentIds: [img.attachmentId] });
	await f.runtime.runs.idle();
	f.runtime.memberFolders.update(f.memberId, { definition: { compactionModel: { mode: 'custom', provider: 'b', model: 'beta' } } });
	const before = f.requests.length;
	f.reply = () => { throw wait(8); };
	f.runtime.runs.optimize(f.memberId);
	await until(() => !!f.runtime.runs.activity(f.memberId)?.request?.retry);
	assert.match(JSON.stringify(f.requests.at(-1)?.input), /data:image\/png/);
	const { requestId } = f.runtime.runs.activity(f.memberId)!.request!;
	if (missing === 'model') f.config.providers.pop();
	else rmSync(img.path);
	f.advance(10_000);
	await f.reopen();
	await f.runtime.runs.idle();
	assert.equal(f.requests.length, before + 1);
	const request = f.runtime.db.get<{ status: string; attempts: number; error: string }>(
		'SELECT status, attempt_count AS attempts, error FROM model_requests WHERE request_id = ?', requestId)!;
	assert.deepEqual([request.status, request.attempts], ['failed', 1]);
	assert.match(request.error, missing === 'model' ? /压缩模型 b \/ beta 不可用/ : /无法读取重试所需的图片资源/);
});
