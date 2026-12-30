import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { RuntimeLog } from '../common/runtimeLog.ts';
import { ModelError, OpenAIModelClient } from '../models/client.ts';
import { ModelConfig } from '../models/config.ts';
import { listAttempts } from '../models/requestArchive.ts';
import { RuntimeServer } from '../server/server.ts';
import { addAi, temporaryDirectory, testRuntime } from '../testing.ts';
import { readRunDiagnostics, type IRunDiagnostics } from './requestDiagnostics.ts';

const SSE = { 'content-type': 'text/event-stream' };
const REPORT = 'HTTP 400 11115 context_length_exceeded 100001 tokens > 100000 maximum Bearer test-secret https://gateway.example/?key=hidden';
const ZERO = { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0 };

function event(response: ServerResponse, type: string, data: object): void {
	response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

/** 先把写出的内容刷到连接再断开，模拟收到成功终态后连接被对端切断；直接 socket.end() 在 Node 24.24 的 fetch 里会在收到响应前就报 fetch failed。 */
function dropConnection(response: ServerResponse): void {
	response.write('', () => response.socket?.end());
}

async function setup(t: TestContext, reply: (response: ServerResponse, call: number) => void, timeout?: number, options: { key?: string; log?: RuntimeLog } = {}) {
	const bytes: number[] = [];
	const upstream = createServer(async (request, response) => {
		response.setHeader('connection', 'close');
		let size = 0;
		for await (const part of request) size += (part as Buffer).length;
		bytes.push(size);
		reply(response, bytes.length);
	});
	await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
	t.after(() => { upstream.closeAllConnections(); upstream.close(); });
	const { port } = upstream.address() as AddressInfo;
	const models = new ModelConfig(() => ({ defaultModel: { provider: 'test', model: 'fake' },
		providers: [{ id: 'test', baseUrl: `http://127.0.0.1:${port}`, apiKey: options.key ?? 'isolated', models: [{ model: 'fake', contextWindow: 1_000_000, vision: true }] }],
	}));
	const runtime = testRuntime(t, { models, modelClient: new OpenAIModelClient(timeout), log: options.log });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '北辰');
	runtime.runs.start();
	const waits: { at: number; attempt: number; maxRetries: number }[] = [];
	let notify = () => {};
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || event.memberId !== memberId) return;
		const request = event.activity?.request;
		if (request?.retry) { waits.push({ attempt: request.attempt, ...request.retry }); notify(); }
	});
	return { runtime, memberId, bytes, waits, wait: () => new Promise<void>(resolve => { notify = resolve; }) };
}

for (const [status, code, retryHeader, count] of [
	[429, 'insufficient_quota', 'true', 1], [429, 'rate_limit_exceeded', undefined, 3], [429, 'unknown_reason', undefined, 2],
	[408, undefined, undefined, 2], [409, undefined, undefined, 1], [409, undefined, 'true', 2], [503, undefined, undefined, 5],
	[400, 'context_length_exceeded', undefined, 1], [400, undefined, undefined, 1],
] as const) {
	test(`SDK HTTP ${status} ${code ?? retryHeader ?? 'no code'} 发出 ${count} 次`, async t => {
		const { runtime, memberId, bytes, waits, wait } = await setup(t, response => {
			response.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_local', ...(retryHeader && { 'x-should-retry': retryHeader }) });
			response.end(JSON.stringify({ error: { message: REPORT, code } }));
		});
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
		t.mock.method(Math, 'random', () => 0);
		let nextWait = wait();
		runtime.timeline.appendUserInput(memberId, { text: '合成消息' });
		for (let attempt = 1; attempt < count; attempt++) {
			await nextWait;
			assert.equal(bytes.length, attempt);
			assert.equal(waits.at(-1)!.attempt, attempt);
			const interval = waits.at(-1)!.at - Date.now();
			assert.equal(interval, status === 429 && code === 'unknown_reason' ? 8000 : 4000 * 2 ** (attempt - 1));
			await new Promise<void>(resolve => setImmediate(resolve));
			nextWait = wait();
			t.mock.timers.tick(interval);
		}
		await runtime.runs.idle();
		const run = runtime.runs.list(memberId)[0]!;
		assert.deepEqual([run.status, run.requestCount, run.endedRequests, run.automaticRetries, run.inputReports], ['failed', 1, 1, count - 1, 0]);
		assert.equal(bytes.length, count);
		const [request] = readRunDiagnostics(runtime.db, memberId, run.runId, {}).requests;
		assert.equal(request!.attemptCount, count);
		assert.equal(request!.bodyBytes, bytes[0]);
		assert.deepEqual(request!.attempts.map(attempt => [attempt.evidence?.httpStatus, attempt.evidence?.code, attempt.evidence?.requestId]),
			Array.from({ length: count }, () => [status, code, 'req_local']));
		assert.doesNotMatch(JSON.stringify(request), /test-secret|gateway\.example|100001/);
		assert.equal(runtime.timeline.hasPendingWake(memberId), true);
	});
}


for (const source of ['response.failed', 'error', 'response.completed'] as const) {
	test(`HTTP 200 ${source} 的结构化超限只发送一次`, async t => {
		const { runtime, memberId, bytes } = await setup(t, response => {
			const error = { code: 'context_length_exceeded', message: 'quota' };
			response.writeHead(200, SSE);
			event(response, source, source === 'error' ? { error } : { response: { status: 'failed', error } });
			response.end();
		});
		runtime.timeline.appendUserInput(memberId, { text: '合成流式终态' });
		await runtime.runs.idle();
		const run = runtime.runs.list(memberId)[0]!;
		const [request] = readRunDiagnostics(runtime.db, memberId, run.runId, {}).requests;
		const [attempt] = request!.attempts;
		assert.deepEqual([bytes.length, run.automaticRetries, attempt!.category, attempt!.evidence?.httpStatus], [1, 0, 'input_limit', 200]);
		assert.equal(attempt!.evidence?.source, source === 'error' ? 'event.error' : source);
		assert.equal(attempt!.evidence?.upstreamStatus, undefined);
	});
}

for (const mode of ['timeout', 'stream_interrupted', 'recovered'] as const) {
	test(`SDK ${mode} 尝试五次，终态和成功用量只统计一次`, async t => {
		let receive: () => void = () => {};
		const { runtime, memberId, bytes, waits, wait } = await setup(t, (response, call) => {
			if (mode === 'timeout') { receive(); return; }
			response.writeHead(200, SSE);
			if (mode === 'recovered' && call === 5) {
				event(response, 'response.completed', { response: { status: 'completed', output: [], usage: ZERO } });
			} else event(response, 'response.output_text.delta', { output_index: 0, delta: '失效片段' });
			response.end();
		}, 1000);
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
		t.mock.method(Math, 'random', () => 0);
		let waiting = wait();
		let arrived = new Promise<void>(resolve => { receive = resolve; });
		runtime.timeline.appendUserInput(memberId, { text: '合成传输故障' });
		for (let attempt = 1; attempt <= 5; attempt++) {
			if (mode === 'timeout') { await arrived; t.mock.timers.tick(1000); }
			if (attempt === 5) break;
			await waiting;
			assert.equal(bytes.length, attempt);
			await new Promise<void>(resolve => setImmediate(resolve));
			waiting = wait();
			arrived = new Promise<void>(resolve => { receive = resolve; });
			t.mock.timers.tick(waits.at(-1)!.at - Date.now());
		}
		await runtime.runs.idle();
		const run = runtime.runs.list(memberId)[0]!;
		const [request] = readRunDiagnostics(runtime.db, memberId, run.runId, {}).requests;
		const recovered = mode === 'recovered';
		assert.deepEqual([bytes.length, run.requestCount, run.automaticRetries, run.inputReports, request!.status], [5, 1, 4, recovered ? 1 : 0, recovered ? 'completed' : 'failed']);
		assert.deepEqual(request!.attempts.map(item => item.category), Array.from({ length: 5 }, (_, i) => recovered && i === 4 ? null : mode === 'timeout' ? 'timeout' : 'stream_interrupted'));
		assert.equal(runtime.runs.usage().requests, recovered ? 1 : 0);
		assert.equal(runtime.timeline.hasPendingWake(memberId), !recovered);
		assert.doesNotMatch(JSON.stringify(runtime.timeline.all(memberId)), /失效片段/);
	});
}

test('流内文案只按未分类失败重试；次试结构化超限立即结束，保留已处理的用量及手动重试', async t => {
	const { runtime, memberId, bytes, wait } = await setup(t, (response, call) => {
		response.writeHead(200, SSE);
		if (call === 1) {
			event(response, 'response.completed', { response: { status: 'completed', usage: ZERO, output: [{ type: 'function_call', name: 'update_plan', call_id: 'one', arguments: '{"items":[]}' }] } });
		} else if (call === 2) {
			event(response, 'response.output_text.delta', { output_index: 0, delta: '丢弃半截内容' });
			event(response, 'response.failed', { response: { status: 'failed', error: { message: REPORT } } });
		} else if (call === 3) {
			event(response, 'error', { error: { code: 'context_length_exceeded', message: REPORT } });
		} else {
			event(response, 'response.completed', { response: { status: 'completed', output: [], usage: { input_tokens: 2100 } } });
		}
		response.end();
	});
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
	t.mock.method(Math, 'random', () => 0);
	const waiting = wait();
	runtime.timeline.appendUserInput(memberId, { text: '合成用例' });
	await waiting;
	assert.equal(runtime.events.current().some(event => event.type === 'run.delta'), false);
	const live = runtime.runs.activity(memberId)!;
	assert.equal(live.request?.retry?.category, 'stream_failure');
	await new Promise<void>(resolve => setImmediate(resolve));
	t.mock.timers.tick(4000);
	await runtime.runs.idle();
	assert.equal(bytes.length, 3);
	const old = runtime.runs.list(memberId)[0]!;
	assert.deepEqual([old.requestCount, old.endedRequests, old.inputTokens, old.inputReports, old.cachedReports, old.outputReports, old.automaticRetries], [2, 2, 0, 1, 1, 1, 1]);
	const diag = readRunDiagnostics(runtime.db, memberId, old.runId, {});
	assert.deepEqual(diag.requests[0]!.attempts.map(item => [item.category, item.decision?.reason]), [['stream_failure', 'retry'], ['input_limit', 'input_limit']]);
	assert.doesNotMatch(JSON.stringify(runtime.timeline.all(memberId)), /丢弃半截内容/);
	runtime.runs.retry(memberId);
	await runtime.runs.idle();
	const [retried, preserved] = runtime.runs.list(memberId);
	assert.equal(retried?.status, 'completed');
	assert.deepEqual([retried?.inputReports, retried?.cachedReports, retried?.outputReports], [1, 0, 0]);
	assert.deepEqual(preserved, old);
	assert.equal(runtime.db.get<{ total: number }>('SELECT COUNT(*) AS total FROM model_request_attempts')?.total, 2);
	const usage = runtime.runs.usage();
	assert.deepEqual([usage.requests, usage.failedRequests, usage.inputTokens, usage.inputReports, usage.cachedReports, usage.outputReports], [2, 1, 2100, 2, 1, 1]);
});

for (const retryAfter of ['60', '61']) {
	test(`上游要求 ${retryAfter} 秒，取消等待或直接结束只记录已开始的尝试`, async t => {
		const { runtime, memberId, bytes, wait } = await setup(t, response => {
			response.writeHead(503, { 'retry-after': retryAfter });
			response.end('');
		});
		const waiting = wait();
		runtime.timeline.appendUserInput(memberId, { text: '测试取消' });
		if (retryAfter === '60') { await waiting; runtime.runs.pause(memberId); }
		await runtime.runs.idle();
		const run = runtime.runs.list(memberId)[0]!;
		const [request] = readRunDiagnostics(runtime.db, memberId, run.runId, {}).requests;
		assert.deepEqual([bytes.length, request!.attemptCount, run.automaticRetries], [1, 1, 0]);
		assert.equal(request!.attempts[0]!.decision?.reason, retryAfter === '60' ? 'retry' : 'wait_too_long');
		assert.equal(request!.status, retryAfter === '60' ? 'stopped' : 'failed');
		if (retryAfter === '61') {
			assert.equal(run.retryAfterAt, request!.attempts[0]!.decision!.retryAfterAt);
			assert.equal(runtime.runs.stopReason(memberId)?.retryAfterAt, run.retryAfterAt);
			assert.doesNotMatch(run.error!, /T\d{2}:\d{2}/);
		}
	});
}

test('同时限流的成员各用独立的退避，取消只停止该成员', async t => {
	const sendRateLimit = (response: ServerResponse) => {
		response.writeHead(429, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }));
	};
	let secondResponse: ServerResponse | undefined;
	let sample = 0;
	const { runtime, memberId, bytes } = await setup(t, (response, call) => {
		if (call !== 2) { sendRateLimit(response); return; }
		if (sample === 0) secondResponse = response;
		else sendRateLimit(response);
	});
	const other = addAi(runtime, '卢安').memberId;
	const waits = new Map<string, number>();
	let resolveBoth: () => void = () => {};
	const both = new Promise<void>(resolve => { resolveBoth = resolve; });
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || !event.activity?.request?.retry) return;
		waits.set(event.memberId, event.activity.request.retry.at);
		if (waits.size === 2) resolveBoth();
		else {
			sample = 0.75;
			if (secondResponse) sendRateLimit(secondResponse);
		}
	});
	t.mock.method(Math, 'random', () => sample);
	const start = Date.now();
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
	runtime.timeline.appendUserInput(memberId, { text: '并行之一' });
	runtime.timeline.appendUserInput(other, { text: '并行之二' });
	await both;
	assert.deepEqual([...waits.values()].sort(), [start + 4000, start + 4300]);
	const first = [...waits.keys()][0]!;
	const second = [...waits.keys()][1]!;
	runtime.runs.pause(second);
	await new Promise<void>(resolve => setImmediate(resolve));
	t.mock.timers.tick(4000);
	await new Promise<void>(resolve => {
		const unsubscribe = runtime.events.subscribe(({ event }) => {
			if (event.type === 'member.activity' && event.memberId === first && event.activity?.request?.attempt === 2 && event.activity.request.retry) {
				unsubscribe();
				resolve();
			}
		});
	});
	runtime.runs.pause(first);
	await runtime.runs.idle();
	assert.equal(bytes.length, 3);
	assert.equal(runtime.runs.list(first)[0]!.automaticRetries, 1);
	assert.equal(runtime.runs.list(second)[0]!.automaticRetries, 0);
});

test('诊断按成员归属鉴权、按请求号分页、软删可读及彻底删除级联', async t => {
	const { runtime, memberId } = await setup(t, response => { response.writeHead(401); response.end(); });
	const other = addAi(runtime, '卢安');
	const runId = runtime.db.run("INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, 'response', 'failed', 1, 2)", memberId).lastId;
	const insert = (status: string, count: number | null) => runtime.db.run(`INSERT INTO model_requests
		(run_id, kind, status, provider, model, seen_through_item_id, started_at, ended_at, attempt_count) VALUES (?, 'response', ?, 'test', 'fake', 0, 1, 2, ?)`, runId, status, count).lastId;
	const first = insert('failed', null);
	insert('completed', 1);
	const last = insert('completed', 2);
	runtime.db.run("INSERT INTO model_request_attempts (request_id, attempt, started_at, status) VALUES (?, 1, 1, 'failed'), (?, 2, 2, 'completed')", last, last);
	const server = new RuntimeServer(runtime, 'test-secret');
	const port = await server.listen(0);
	t.after(() => server.close());
	const path = (member: string) => `http://127.0.0.1:${port}/v1/members/${member}/runs/${runId}/diagnostics`;
	const get = (member = memberId, query = '') => fetch(path(member) + query, { headers: { Authorization: 'Bearer test-secret' } });
	assert.equal((await fetch(path(memberId))).status, 401);
	assert.equal((await get(other.memberId)).status, 404);
	const one = await (await get(memberId, '?limit=1')).json() as IRunDiagnostics;
	assert.deepEqual([one.requests[0]!.requestId, one.requests[0]!.attemptCount, one.nextAfter], [first, null, first]);
	const two = await (await get(memberId, `?limit=1&after=${first}`)).json() as IRunDiagnostics;
	assert.deepEqual([two.requests[0]!.requestId, two.requests[0]!.attempts.length, two.nextAfter], [last, 2, null]);
	runtime.memberFolders.remove(memberId);
	assert.equal((await get()).status, 200);
	runtime.memberFolders.restore(memberId);
	assert.equal((await get()).status, 200);
	runtime.memberFolders.remove(memberId);
	await runtime.purgeMember(memberId);
	assert.equal((await get()).status, 404);
	assert.equal(runtime.db.get('SELECT 1 FROM model_request_attempts'), undefined);
});

for (const [title, type, payload, count, category, reason] of [
	['外层额度码', 'error', { code: 'insufficient_quota', error: { code: 'unknown' } }, 1, 'quota', 'quota'],
	['事件超限码', 'response.failed', { code: 'context_length_exceeded', response: { status: 'failed', error: {} } }, 1, 'input_limit', 'input_limit'],
	['事件禁止重试', 'response.failed', { retryable: false, response: { status: 'failed', error: { code: 'server_error', retryable: true } } }, 1, 'server_error', 'forbidden'],
	['上游 429 优先于笼统错误码', 'response.failed', { response: { status: 'failed', error: { http_status: 429, code: 'server_error' } } }, 2, 'unknown_rate_limit', 'exhausted'],
] as const) {
	test(`SDK ${title}只发送 ${count} 次`, async t => {
		const { runtime, memberId, bytes, wait } = await setup(t, response => {
			response.writeHead(200, SSE);
			event(response, type, { message: REPORT, ...payload });
			response.end();
		});
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
		t.mock.method(Math, 'random', () => 0);
		const waiting = wait();
		runtime.timeline.appendUserInput(memberId, { text: title });
		if (count > 1) {
			await waiting;
			await new Promise<void>(resolve => setImmediate(resolve));
			t.mock.timers.tick(8000);
		}
		await runtime.runs.idle();
		const [run] = runtime.runs.list(memberId);
		const [request] = readRunDiagnostics(runtime.db, memberId, run!.runId, {}).requests;
		assert.deepEqual([bytes.length, request!.category, request!.retryReason], [count, category, reason]);
		if (title === '外层额度码') assert.deepEqual(request!.attempts[0]?.evidence?.reportedCodes?.map(item => item.value), ['unknown', 'insufficient_quota']);
		if (title === '事件禁止重试') assert.equal(request!.attempts[0]?.evidence?.conflictingRetry, true);
	});
}

for (const [status, type, usage, expected] of [
	['incomplete', 'response.incomplete', { input_tokens: 341, input_tokens_details: { cached_tokens: 100 }, output_tokens: 81, output_tokens_details: { reasoning_tokens: 63 } }, [341, 100, 81]],
	['failed', 'response.failed', { input_tokens: 1234, input_tokens_details: { cached_tokens: 12 } }, [1234, 12, null]],
] as const) {
	test(`失败终态 ${type} 保存真实的独立用量，工具和全局用量不受影响`, async t => {
		const { runtime, memberId, bytes } = await setup(t, response => {
			response.writeHead(200, SSE);
			const output = [{ type: 'function_call', name: 'update_plan', arguments: '{"items":[]}', call_id: 'call_unsafe' }];
			event(response, type, { response: { status, usage, output, ...(status === 'failed' ? { error: { code: 'context_length_exceeded' } } : { incomplete_details: { reason: 'max_output_tokens' } }) } });
			response.end();
		});
		runtime.timeline.appendUserInput(memberId, { text: '失败用量' });
		await runtime.runs.idle();
		const [run] = runtime.runs.list(memberId);
		const [request] = readRunDiagnostics(runtime.db, memberId, run!.runId, {}).requests;
		assert.equal(bytes.length, 1);
		assert.deepEqual([request!.inputTokens, request!.cachedTokens, request!.outputTokens], expected);
		assert.equal(request!.reasoningTokens, status === 'incomplete' ? 63 : null);
		assert.deepEqual([run!.successfulRequests, run!.inputReports, run!.cachedReports, run!.outputReports], [0, 0, 0, 0]);
		assert.equal(runtime.runs.usage().inputTokens, 0);
		assert.equal(runtime.runs.usageOverview({ range: 'all', timeZone: 'UTC' }).totals.inputTokens, 0);
		assert.ok(runtime.timeline.hasPendingWake(memberId));
		assert.equal(runtime.timeline.all(memberId).some(item => item.kind === 'tool_result' || item.kind === 'model_output'), false);
	});
}

test('响应头前断开仍重试，第二次完成后断开不再重发；诊断写入日志、请求记录和失败尝试', { timeout: 10000 }, async t => {
	const directory = temporaryDirectory(t);
	const log = new RuntimeLog(directory);
	const key = 'syntheticTransportKey';
	const { runtime, memberId, bytes, waits, wait } = await setup(t, (res, attempt) => {
		if (attempt === 1) { res.socket?.end(); return; }
		res.writeHead(200, { ...SSE, 'x-request-id': `req_${key}` });
		event(res, 'response.completed', { response: { status: 'completed', id: 'resp_private',
			output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '仅此一条' }] }],
			usage: { input_tokens: 100, output_tokens: 17, input_tokens_details: { cached_tokens: 45 } } } });
		dropConnection(res);
	}, undefined, { log, key });
	const debug = runtime.requestDebug;
	debug.change('summary', debug.state.version);
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
	t.mock.method(Math, 'random', () => 0);
	const waiting = wait();
	runtime.timeline.appendUserInput(memberId, { text: '模拟重试' });
	await waiting;
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(waits[0]!.at - Date.now(), 4000);
	const repeated = wait().then(() => assert.fail('已收到成功终态却再次计划重试'));
	t.mock.timers.tick(4000);
	await Promise.race([runtime.runs.idle(), repeated]);
	const run = runtime.runs.list(memberId)[0]!;
	assert.deepEqual([bytes.length, waits.length, run.status, run.automaticRetries, run.inputTokens, run.cachedTokens, run.outputTokens],
		[2, 1, 'completed', 1, 100, 45, 17]);
	assert.equal(runtime.timeline.all(memberId).filter(item => item.kind === 'model_output').length, 1);
	const diagnostic = () => readRunDiagnostics(runtime.db, memberId, run.runId, {}).requests[0]!;
	const first = diagnostic().attempts[0]!;
	assert.equal(first.evidence?.transport?.transportErrorCode, 'UND_ERR_SOCKET');
	assert.equal(first.evidence.transport.requestBodySent, true);
	assert.equal(first.evidence.transport.responseHeadersReceived, false);
	assert.equal(first.decision?.reason, 'retry');
	await debug.flush();
	const paths = await listAttempts(debug.state.directory!);
	const metadata = paths.map(row => JSON.parse(readFileSync(join(row.path, 'metadata.json'), 'utf8')));
	assert.deepEqual(metadata[0].transport, first.evidence.transport);
	assert.equal(metadata[1].transport.recoveredAfterCompleted, true);
	assert.deepEqual(diagnostic().attempts[1]?.evidence?.transport, metadata[1].transport);
	assert.equal(diagnostic().attempts[1]?.evidence?.requestId, undefined);
	await log.close();
	const logs = readFileSync(join(directory, 'logs/runtime.log'), 'utf8');
	assert.match(logs, /"transportErrorCode":"UND_ERR_SOCKET"/);
	assert.match(logs, /"recoveredAfterCompleted":true/);
	assert.doesNotMatch(logs + JSON.stringify(metadata) + JSON.stringify(diagnostic()), /仅此一条|syntheticTransportKey|resp_private|127\.0\.0\.1/);
	// 读取历史诊断时也要重新过滤，不信任手工修改或旧版写入的字段。
	runtime.db.run('UPDATE model_request_attempts SET evidence_json=? WHERE request_id=? AND attempt=1', JSON.stringify({
		source: 'sdk.connection', transport: { requestBodySent: true, transportErrorCode: 'PRIVATE', raw: REPORT, firstResponseMs: -1, outputStarted: 'yes' },
	}), diagnostic().requestId);
	assert.deepEqual(diagnostic().attempts[0]?.evidence?.transport, { requestBodySent: true });
});

test('首次完成后断开：运行时只交付一次工具调用，后续请求是返回工具结果而非重试', { timeout: 8000 }, async t => {
	const { runtime, memberId, bytes, waits } = await setup(t, (res, attempt) => {
		res.writeHead(200, SSE);
		if (attempt === 1) {
			const item = { type: 'function_call', call_id: 'call1', name: 'send_message', arguments: JSON.stringify({ target_name: peer.name, target: peer.memberId, text: '仅发送一次' }) };
			event(res, 'response.output_item.done', { output_index: 0, item });
			event(res, 'response.completed', { response: { status: 'completed', output: [item], usage: { input_tokens: 50, output_tokens: 7 } } });
			dropConnection(res);
		} else {
			event(res, 'response.completed', { response: { status: 'completed', output: [], usage: ZERO } });
			res.end();
		}
	});
	const peer = runtime.members.createHuman('伙伴');
	runtime.messages.send(peer.memberId, { kind: 'direct', memberId }, '请汇报');
	await runtime.runs.idle();
	const run = runtime.runs.list(memberId)[0]!;
	assert.deepEqual([bytes.length, waits.length, run.status, run.requestCount, run.inputTokens, run.outputTokens], [2, 0, 'completed', 2, 50, 7]);
	assert.equal(runtime.timeline.all(memberId).filter(item => item.kind === 'tool_result').length, 1);
	assert.equal(runtime.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE sender_member_id = ?', memberId)?.n, 1);
	assert.equal(runtime.db.get('SELECT 1 FROM model_request_attempts'), undefined);
});

test('已知凭据回显从所有协议标识、诊断返回和日志里移除', async t => {
	const directory = temporaryDirectory(t);
	const log = new RuntimeLog(directory);
	const key = 'syntheticKeyForRequest';
	const { runtime, memberId } = await setup(t, response => {
		response.writeHead(200, { ...SSE, 'x-request-id': `request_${key}_echo` });
		event(response, 'response.failed', { code: 'insufficient_quota', response: { id: `response_${key}`, status: 'failed', error: {
			code: `code_${key}`, type: `${key}_type`, param: `${key}_param`, message: REPORT,
		} } });
		response.end();
	}, undefined, { key, log });
	runtime.timeline.appendUserInput(memberId, { text: '回显' });
	await runtime.runs.idle();
	const [run] = runtime.runs.list(memberId);
	const result = readRunDiagnostics(runtime.db, memberId, run!.runId, {});
	assert.equal(result.requests[0]?.category, 'quota');
	assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(runtime.db.all('SELECT * FROM model_request_attempts')), /syntheticKeyForRequest/);
	await log.close();
	assert.doesNotMatch(readFileSync(join(directory, 'logs/runtime.log'), 'utf8'), /syntheticKeyForRequest/);
});

for (const phase of ['first_failure', 'retry_success'] as const) {
	test(`尝试明细 ${phase} 约束失败后，主请求及已读仍按模型结果收尾`, async t => {
		const { runtime, memberId, bytes, wait } = await setup(t, (response, count) => {
			if (count === 1) response.writeHead(phase === 'first_failure' ? 400 : 503);
			else { response.writeHead(200, SSE); event(response, 'response.completed', { response: { output: [], status: 'completed', usage: ZERO } }); }
			response.end();
		});
		runtime.db.run(phase === 'first_failure'
			? `CREATE TRIGGER test_attempt BEFORE INSERT ON model_request_attempts WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'fixture'); END`
			: `CREATE TRIGGER test_attempt BEFORE UPDATE ON model_request_attempts WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
		const success = phase === 'retry_success';
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
		t.mock.method(Math, 'random', () => 0);
		const retry = wait();
		runtime.timeline.appendUserInput(memberId, { text: '诊断写入失败' });
		if (success) {
			await retry;
			await new Promise<void>(resolve => setImmediate(resolve));
			t.mock.timers.tick(4000);
		}
		await runtime.runs.idle();
		const [run] = runtime.runs.list(memberId);
		const [request] = readRunDiagnostics(runtime.db, memberId, run!.runId, {}).requests;
		assert.deepEqual([bytes.length, run!.status, request!.status, request!.attempts.length], success ? [2, 'completed', 'completed', 1] : [1, 'failed', 'failed', 0]);
		assert.equal(runtime.timeline.hasPendingWake(memberId), !success);
	});
}

test('SDK 独立中止保留未读，用户主动重试才建立新运行', async t => {
	let calls = 0;
	const models = new ModelConfig(() => ({ defaultModel: { provider: 'test', model: 'fake' },
		providers: [{ id: 'test', baseUrl: 'http://localhost', apiKey: 'fixture', models: [{ model: 'fake' }] }],
	}));
	const runtime = testRuntime(t, { models, modelClient: { async respond() {
		if (++calls === 1) throw new ModelError('stopped', 'synthetic stop', { source: 'sdk.abort' });
		return { output: [], usage: undefined };
	} } });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '独立中止');
	runtime.runs.start();
	runtime.timeline.appendUserInput(memberId, { text: '保留未读' });
	await runtime.runs.idle();
	assert.equal(calls, 1);
	assert.ok(runtime.timeline.hasPendingWake(memberId));
	assert.equal(runtime.runs.list(memberId)[0]?.status, 'stopped');
	runtime.runs.resume(memberId);
	await runtime.runs.idle();
	assert.equal(calls, 1);
	runtime.runs.retry(memberId, runtime.runs.stopReason(memberId)?.runId);
	await runtime.runs.idle();
	assert.equal(calls, 2);
	assert.equal(runtime.runs.list(memberId)[0]?.status, 'completed');
});

test('启动恢复的整理请求带只读诊断入口，无时间线新增项', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '整理恢复');
	for (const kind of ['response', 'optimization']) {
		const runId = runtime.db.run('INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, ?, \'running\', 1)', memberId, kind).lastId;
		const requestId = runtime.db.run(`INSERT INTO model_requests (run_id, kind, status, provider, model, seen_through_item_id, started_at, attempt_count)
			VALUES (?, 'optimization', 'running', 'test', 'fixture', 0, 1, 2)`, runId).lastId;
		runtime.db.run("INSERT INTO model_request_attempts (request_id, attempt, status, started_at) VALUES (?, 2, 'running', 2)", requestId);
		if (kind === 'response') {
			// 同一运行还可能有前一张正常整理卡。它自己的重试不归入恢复汇总。
			runtime.db.run(`INSERT INTO model_requests (run_id, kind, status, provider, model, seen_through_item_id, started_at, attempt_count)
				VALUES (?, 'optimization', 'completed', 'test', 'fixture', 0, 1, 4)`, runId);
		}
	}
	const completedRun = runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, 'optimization', 'stopped', 1, 2)`, memberId).lastId;
	runtime.db.run(`INSERT INTO model_requests (run_id, kind, status, provider, model, seen_through_item_id, started_at, attempt_count, retry_reason, error)
		VALUES (?, 'optimization', 'stopped', 'test', 'fixture', 0, 1, 3, 'stopped', '运行时退出时中断')`, completedRun);
	const legacyRun = runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, 'optimization', 'stopped', 1, 2)`, memberId).lastId;
	runtime.db.run(`INSERT INTO model_requests (run_id, kind, status, provider, model, seen_through_item_id, started_at, attempt_count, error)
		VALUES (?, 'optimization', 'stopped', 'test', 'fixture', 0, 1, 2, '旧恢复说明')`, legacyRun);
	const before = runtime.timeline.all(memberId);
	runtime.runs.start();
	await runtime.runs.idle();
	assert.deepEqual(runtime.timeline.all(memberId), before);
	runtime.db.run(`UPDATE model_requests SET error = '改写后的说明' WHERE retry_reason = 'runtime_interrupted'`);
	const runs = runtime.runs.list(memberId);
	assert.equal(runs.find(run => run.runId === completedRun)?.recoveredOptimization, undefined);
	assert.equal(runs.find(run => run.runId === legacyRun)?.recoveredOptimizationRetries, 1);
	for (const run of runs.filter(item => item.runId !== completedRun && item.runId !== legacyRun)) {
		assert.equal(run.recoveredOptimization, true);
		assert.equal(run.hasResponseDiagnostics, false);
		assert.equal(run.recoveredOptimizationRetries, 1);
		assert.equal(run.responseRetries, 0);
		assert.equal(run.automaticRetries, run.kind === 'response' ? 4 : 1);
		const { requests } = readRunDiagnostics(runtime.db, memberId, run.runId, { recovered: true });
		assert.equal(requests.length, 1);
		const [request] = requests;
		assert.equal(request?.attempts[0]?.status, 'interrupted');
		assert.equal(request?.retryReason, 'runtime_interrupted');
	}
});
for (const [sseType, dataType] of [
	['response.failed', 'response.completed'], ['response.completed', 'response.failed'],
	['response.incomplete', 'response.completed'], ['response.completed', 'response.incomplete'],
] as const) {
	test(`SSE ${sseType} 与 data ${dataType} 冲突，保留未读且不执行完整工具`, async t => {
		const failed = sseType === 'response.failed' || dataType === 'response.failed';
		const { runtime, memberId, bytes, wait } = await setup(t, (response, count) => {
			response.writeHead(200, SSE);
			const output = [{ type: 'function_call', name: 'update_plan', arguments: '{"items":[]}', call_id: 'call_fixture' }];
			response.write(`event: ${sseType}\ndata: ${JSON.stringify({ type: dataType, response: { status: 'completed', output } })}\n\n`);
			event(response, 'response.completed', { response: { status: 'completed', output: count === 1 ? output : [] } });
			response.end();
		});
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
		t.mock.method(Math, 'random', () => 0);
		let waiting = wait();
		runtime.timeline.appendUserInput(memberId, { text: '协议冲突合成样例' });
		if (failed) {
			for (const delay of [4000, 8000, 16000, 32000]) {
				await waiting;
				await new Promise<void>(resolve => setImmediate(resolve));
				waiting = wait();
				t.mock.timers.tick(delay);
			}
		}
		await runtime.runs.idle();
		const [run] = runtime.runs.list(memberId);
		const [request] = readRunDiagnostics(runtime.db, memberId, run!.runId, {}).requests;
		assert.deepEqual([bytes.length, run!.status, run!.requestCount], [failed ? 5 : 1, 'failed', 1]);
		assert.equal(request!.attempts[0]!.evidence?.source, failed ? 'response.failed' : 'response.incomplete');
		assert.equal(runtime.timeline.hasPendingWake(memberId), true);
		assert.ok(runtime.timeline.all(memberId).every(item => item.kind !== 'tool_result' && item.kind !== 'model_output'));
	});
}

for (const [payload, category, count] of [
	[{ response: { status: 'failed', error: { code: 'insufficient_quota' } } }, 'quota', 1],
	[{ code: 'invalid_api_key' }, 'client_error', 1],
	[{ error: { type: 'authentication_error' } }, 'client_error', 1],
	[{ code: 'unknown_code', response: { error: { message: 'invalid_api_key' } } }, 'stream_failure', 5],
] as const) {
	test(`SSE error ${JSON.stringify(payload)} 按结构化信号实发 ${count} 次`, async t => {
		const { runtime, memberId, bytes, wait } = await setup(t, response => {
			response.writeHead(200, SSE);
			event(response, 'error', payload);
			response.end();
		});
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
		t.mock.method(Math, 'random', () => 0);
		let waiting = wait();
		runtime.timeline.appendUserInput(memberId, { text: '流内鉴权合成样例' });
		for (let attempt = 1; attempt < count; attempt++) {
			await waiting;
			await new Promise<void>(resolve => setImmediate(resolve));
			waiting = wait();
			t.mock.timers.tick(4000 * 2 ** (attempt - 1));
		}
		await runtime.runs.idle();
		const [run] = runtime.runs.list(memberId);
		const [request] = readRunDiagnostics(runtime.db, memberId, run!.runId, {}).requests;
		assert.deepEqual([bytes.length, request!.category, run!.status], [count, category, 'failed']);
		if (category === 'quota') assert.equal(request!.attempts[0]!.basis, 'event.error.error.code');
	});
}

test('成功用量独立于失败、停止和等待，诊断分页保留真实步骤', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { db } = runtime;
	const { memberId } = addAi(runtime, '展示用量');
	const runId = db.run("INSERT INTO runs(member_id, kind, status, started_at, ended_at, error) VALUES (?, 'response', 'failed', 1, 99, ?)", memberId, REPORT).lastId;
	const insert = (status: string, attempts: number | null, input: number, cached: number, output: number, end: number | null) => db.run(`
		INSERT INTO model_requests(run_id,kind,status,provider,model,seen_through_item_id,started_at,ended_at,attempt_count,input_tokens,cached_tokens,output_tokens)
		VALUES (?, 'response', ?, 'test','fixture',0,1,?,?,?,?,?)`, runId, status, end, attempts, input, cached, output).lastId;
	for (let step = 0; step < 10; step++) insert('completed', step < 5 ? null : 1, 100_000, 90_000, 2_000, 2);
	const failed = insert('failed', 3, 777_777, 123, 555_555, 3);
	const addAttempt = (id: number, raw: string) => db.run(`INSERT INTO model_request_attempts(request_id, attempt, started_at, ended_at, status, evidence_json, summary)
		VALUES (?,1,1,2,'failed',?,?)`, id, raw, REPORT);
	addAttempt(failed, JSON.stringify({ source: 'sdk.http', httpStatus: 429, code: 'rate_limit_exceeded', requestId: 'req_fixture', response: REPORT }));
	const check = () => runtime.runs.list(memberId)[0]!;
	const result = check();
	assert.deepEqual([result.requestCount, result.endedRequests, result.successfulRequests, result.automaticRetries], [11, 11, 10, 2]);
	assert.deepEqual([result.inputTokens, result.cachedTokens, result.outputTokens, result.inputReports, result.cachedReports, result.outputReports], [1_000_000, 900_000, 20_000, 10, 10, 10]);
	assert.equal(runtime.runs.usage().inputTokens, result.inputTokens);
	assert.equal(runtime.runs.usageOverview({ range: 'all', timeZone: 'UTC' }).totals.outputTokens, result.outputTokens);
	for (const [index, payload] of ['{"source":"superseded","code":"x"}', '{"source":"invalid","httpStatus":429}', '{"source":"sdk.http","code":true}', '{"source":"sdk.http","httpStatus":403.5}', '{invalid'].entries()) {
		const id = insert('failed', 1, 0, 0, 0, index + 4);
		db.run('UPDATE model_requests SET input_tokens = NULL, cached_tokens = NULL, output_tokens = NULL WHERE request_id = ?', id);
		addAttempt(id, payload);
	}
	const stopped = insert('stopped', 1, 55, 44, 33, 9);
	insert('running', 1, 999, 777, 555, null);
	const page = readRunDiagnostics(db, memberId, runId, { display: true, limit: 1 });
	assert.deepEqual(page.requests.map(request => [request.step, request.requestId, request.inputTokens]), [[11, failed, 777_777]]);
	assert.equal(page.nextAfter, failed);
	assert.doesNotMatch(JSON.stringify(page), /Bearer|gateway\.example|test-secret/);
	assert.deepEqual(readRunDiagnostics(db, memberId, runId, { display: true, after: page.nextAfter! }).requests.map(request => request.requestId), [stopped]);
	assert.deepEqual([check().requestCount, check().endedRequests, check().successfulRequests, check().inputTokens], [18, 17, 10, 1_000_000]);
	db.run("UPDATE model_requests SET status = 'completed', input_tokens = 0, cached_tokens = NULL, output_tokens = 1 WHERE request_id = ?", failed);
	assert.deepEqual([check().successfulRequests, check().inputReports, check().cachedReports, check().outputReports, check().outputTokens], [11, 11, 10, 11, 20_001]);
});

test('运行吞吐只累计同时具备耗时和正输出的成功请求，不把失败、旧数据、缺报或零混入分子分母', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '计时用量');
	const runId = runtime.db.run(`INSERT INTO runs(member_id, kind, status, started_at) VALUES (?, 'response', 'running', 1)`, memberId).lastId;
	const insert = (status: string, tokens: number | null, duration: number | null) => runtime.db.run(`INSERT INTO model_requests
		(run_id,kind,status,provider,model,seen_through_item_id,started_at,output_tokens,output_duration_ms)
		VALUES (?, 'response', ?, 'test','fixture',0,1,?,?)`, runId, status, tokens, duration);
	insert('completed', 800, null);
	insert('completed', null, 4000);
	insert('completed', 0, 5000);
	for (const status of ['failed', 'running', 'stopped']) insert(status, 3000, 3000);
	assert.ok(!('outputSpeed' in runtime.runs.list(memberId)[0]!));
	insert('completed', 100, 1000);
	insert('completed', 2000, 40000);
	insert('completed', 600, 5000);
	const run = runtime.runs.list(memberId)[0]!;
	assert.deepEqual(run.outputSpeed, { outputTokens: 2700, durationMs: 46000, requests: 3 });
	assert.deepEqual([run.successfulRequests, run.outputReports, run.outputTokens], [6, 5, 3500]);
	assert.equal(runtime.runs.usage().outputTokens, 3500);
});

test('运行列表按摘要判断入口，展开后再读取尝试和过滤错误字段', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { db } = runtime;
	const { memberId } = addAi(runtime, '历史结果');
	const add = (status: string, count: number | null, category: string | null, reason: string | null = null) => {
		const runId = db.run("INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, 'response', ?, 1, 2)", memberId, status).lastId;
		const request = db.run(`INSERT INTO model_requests (run_id, kind, status, provider, model, seen_through_item_id,
			started_at, ended_at, attempt_count, failure_category, retry_reason)
			VALUES (?, 'response', ?, 'test', 'fixture', 0, 1, 2, ?, ?, ?)`, runId, status, count, category, reason).lastId;
		return { runId, request };
	};
	const legacy = add('failed', null, null);
	const missing = add('completed', 3, null);
	const quota = add('failed', 1, 'quota', 'quota');
	const interrupted = add('stopped', 1, null, 'runtime_interrupted');
	const unknown = add('failed', 1, 'unrecognized');
	const recovered = add('completed', 2, null);
	const addAttempt = (id: number, evidence: string) => db.run(`INSERT INTO model_request_attempts
		(request_id, attempt, status, started_at, ended_at, evidence_json) VALUES (?, 1, 'failed', 1, 2, ?)`, id, evidence);
	addAttempt(quota.request, JSON.stringify({ source: 'sdk.http', httpStatus: 429, code: 'insufficient_quota', message: REPORT }));
	addAttempt(recovered.request, '{invalid');
	const queries = t.mock.method(db, 'all');
	const rows = runtime.runs.list(memberId);
	assert.equal(queries.mock.calls.length, 1);
	assert.doesNotMatch(queries.mock.calls[0]!.arguments[0], /evidence_json|decision_json|json_extract|json_valid/i);
	const details = (id: number) => rows.find(row => row.runId === id)!.hasResponseDetails;
	assert.deepEqual([legacy, missing, quota, interrupted, unknown, recovered].map(item => details(item.runId)), [false, false, true, true, false, true]);
	assert.equal(rows.find(row => row.runId === missing.runId)!.responseRetries, 2);
	const single = readRunDiagnostics(db, memberId, quota.runId, { display: true });
	assert.equal(single.requests[0]?.attempts[0]?.evidence?.code, 'insufficient_quota');
	assert.doesNotMatch(JSON.stringify(single), /test-secret/);
	assert.equal(readRunDiagnostics(db, memberId, recovered.runId, { display: true }).requests[0]?.attempts[0]?.evidence, null);
	assert.deepEqual(runtime.runs.list(memberId, 2, 2).map(row => row.runId), [recovered.runId, unknown.runId]);
	assert.deepEqual(runtime.runs.list(memberId, 2, 3), []);
});
