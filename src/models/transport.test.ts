import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ModelError, OpenAIModelClient } from './client.ts';
import { decideRetry } from './failures.ts';

const call = { type: 'function_call', call_id: 'c1', name: 'demo', arguments: '{"text":"private"}', status: 'completed' };
const done = { type: 'response.output_item.done', output_index: 0, item: call };
const final = { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [call],
	usage: { input_tokens: 100, output_tokens: 17, input_tokens_details: { cached_tokens: 45, cache_write_tokens: 5 } },
	prompt_cache_diagnostics: { type: 'cache_hit' } } };
const sse = (v: object) => `data: ${JSON.stringify(v)}\n\n`;
const request = (baseUrl: string) => ({ connection: { baseUrl, apiKey: 'private' }, model: 'fixture', reasoningEffort: null, promptCacheKey: 'private', input: [], tools: [] });
const ignore = () => {};

async function endpoint(t: TestContext, reply: (response: ServerResponse, path: string) => void) {
	const server = createServer((req, res) => {
		req.resume();
		req.on('end', () => reply(res, req.url!));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

for (const close of ['FIN', 'RST'] as const) {
	test(`收到成功终态后 HTTP 缺少结束块（${close}）：保留完整工具调用、用量和缓存信息`, async t => {
		const url = await endpoint(t, res => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write(sse(done) + sse(final));
			setTimeout(() => close === 'FIN' ? res.socket?.end() : res.socket?.resetAndDestroy(), 60);
		});
		const r = await new OpenAIModelClient().respond(request(url), AbortSignal.timeout(5000), ignore, ignore);
		assert.deepEqual(r.output, [call]);
		assert.equal(r.responseId, 'resp_test');
		assert.equal(r.supportsCacheComparison, true);
		assert.deepEqual(r.cacheDiagnostic, { type: 'cache_hit' });
		assert.deepEqual(r.usage, { inputTokens: 100, cachedTokens: 45, outputTokens: 17, cacheWriteTokens: 5, plainInputTokens: 50 });
		assert.equal(r.transport?.recoveredAfterCompleted, true);
		assert.equal(r.transport?.completedReceived, true);
		assert.equal(r.transport?.requestBodySent, true);
		assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(r.transport!.transportErrorCode!));
		assert.doesNotMatch(JSON.stringify(r.transport), /private|demo|127\.0\.0\.1|resp_test/);
	});
}

test('同一客户端并行请求按实际请求对象归属，区分响应头前和输出途中断开', async t => {
	const url = await endpoint(t, (res, path) => {
		if (path === '/early') { res.socket?.end(); return; }
		res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'r_late' });
		res.write(sse(done));
		setTimeout(() => res.socket?.end(), 30);
	});
	const client = new OpenAIModelClient();
	await Promise.all(['/early', '/late', '/early', '/late'].map(async path => {
		const late = path === '/late';
		await assert.rejects(client.respond(request(url + path), AbortSignal.timeout(5000), ignore, ignore), error => {
			assert.ok(error instanceof ModelError);
			const e = error.evidence, d = e.transport;
			assert.equal(e.source, late ? 'stream.interrupted' : 'sdk.connection');
			assert.equal(e.requestId, late ? 'r_late' : undefined);
			assert.equal(d?.transportErrorCode, 'UND_ERR_SOCKET');
			assert.equal(d.connectionEstablished, true);
			assert.equal(d.connectionReused, false);
			assert.equal(d.requestBodySent, true);
			assert.equal(d.responseHeadersReceived, late);
			assert.equal(d.firstEventReceived, late);
			assert.equal(d.outputStarted, late);
			assert.equal(d.completedReceived, false);
			assert.equal(typeof d.firstResponseMs === 'number', late);
			assert.equal(decideRetry(e, 1, false, 0, () => 0).waitMs, 4000);
			return true;
		});
	}));
});

test('未建立连接与发完正文后断开的证据不同，均沿用网络错误重试', async () => {
	const server = createServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address() as AddressInfo;
	await new Promise<void>(resolve => server.close(() => resolve()));
	await assert.rejects(new OpenAIModelClient().respond(request(`http://127.0.0.1:${port}`), AbortSignal.timeout(5000), ignore, ignore), error => {
		assert.ok(error instanceof ModelError);
		const d = error.evidence.transport;
		assert.equal(d?.transportErrorCode, 'ECONNREFUSED');
		assert.equal(d.connectionEstablished, false);
		assert.equal(d.connectionReused, undefined);
		assert.equal(d.requestBodySent, false);
		assert.equal(d.responseHeadersReceived, false);
		assert.equal(decideRetry(error.evidence, 1, false, 0, () => 0).reason, 'retry');
		return true;
	});
});

test('对端报告的同名错误码不能当成底层连接故障', async t => {
	const url = await endpoint(t, res => {
		res.writeHead(503, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ error: { code: 'ECONNRESET' } }));
	});
	await assert.rejects(new OpenAIModelClient().respond(request(url), AbortSignal.timeout(5000), ignore, ignore), error => {
		assert.ok(error instanceof ModelError);
		assert.equal(error.evidence.code, 'ECONNRESET');
		assert.equal(error.evidence.transport?.responseHeadersReceived, true);
		assert.equal(error.evidence.transport.transportErrorCode, undefined);
		return true;
	});
});

test('网络诊断区分新建和复用连接，首次成功不伪造收尾异常', async t => {
	const sockets = new Set();
	const url = await endpoint(t, res => {
		sockets.add(res.socket);
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		res.end(sse(final));
	});
	const client = new OpenAIModelClient();
	for (const reused of [false, true]) {
		const r = await client.respond(request(url), AbortSignal.timeout(5000), ignore, ignore);
		assert.equal(r.transport?.connectionReused, reused);
		assert.equal(r.transport?.recoveredAfterCompleted, undefined);
		assert.equal(r.transport?.transportErrorCode, undefined);
		await new Promise<void>(resolve => setImmediate(resolve));
	}
	assert.equal(sockets.size, 1);
});

// 以拉取下一块为界断流，确保终态先交给 SDK；不依赖定时器或机器负载。
function interrupted(t: TestContext, chunks: string[], error: unknown, end?: () => void) {
	t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
		pull(controller) {
			const chunk = chunks.shift();
			if (chunk !== undefined) { controller.enqueue(new TextEncoder().encode(chunk)); return; }
			end?.();
			controller.error(error);
		},
	}, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } }));
}
const reset = new TypeError('private', { cause: Object.assign(new Error('private'), { code: 'ECONNRESET' }) });
const local = request('http://127.0.0.1:1');

for (const [name, chunks] of [
	['只有逐项完成', [sse(done)]],
	['缺少明确成功状态', [sse({ type: final.type, response: { output: [call] } })]],
	['缺失输出列表和逐项结果', [sse({ type: final.type, response: { status: 'completed' } })]],
	['工具参数截断', [sse({ ...final, response: { ...final.response, output: [{ ...call, arguments: '{' }] } })]],
	['逐项与最终参数冲突', [sse({ ...done, item: { ...call, arguments: '{}' } }), sse(final)]],
	['终态之后再次开始输出', [sse(final), sse({ type: 'response.output_text.delta', output_index: 1, delta: 'more' })]],
	['终态后 SSE 语法错误', [sse(final), 'data: {invalid}\n\n']],
	['后续明确失败', [sse(final), sse({ type: 'response.failed', response: { status: 'failed' } })]],
	['后续不完整终态', [sse(final), sse({ type: 'response.incomplete', response: { status: 'incomplete' } })]],
	['相互矛盾的完成事件', [sse(final), sse({ ...final, response: { ...final.response, output: [] } })]],
] as const) {
	test(`${name}：不得借收尾断开交付错误结果`, async t => {
		interrupted(t, [...chunks], reset);
		await assert.rejects(new OpenAIModelClient().respond(local, new AbortController().signal, ignore, ignore), ModelError);
	});
}

test('无 Undici 事件也能从异常链恢复终态，未知的连接状态不补猜', async t => {
	interrupted(t, [sse(done), sse({ type: final.type, response: { status: 'completed', output: [] } })], reset);
	const result = await new OpenAIModelClient().respond(local, new AbortController().signal, ignore, ignore);
	assert.deepEqual(result.output, [call]);
	assert.equal(result.transport?.connectionEstablished, undefined);
	assert.equal(result.transport?.requestBodySent, undefined);
	assert.equal(result.transport?.transportErrorCode, 'ECONNRESET');
	assert.equal(result.transport?.recoveredAfterCompleted, true);
});

test('解析成功后主动取消仍优先，不向执行器交付工具调用', async t => {
	const controller = new AbortController();
	interrupted(t, [sse(final)], reset, () => controller.abort(new Error('主动取消')));
	await assert.rejects(new OpenAIModelClient().respond(local, controller.signal, ignore, ignore), /主动取消/);
});

test('非网络异常不能靠错误文本或任意 code 冒充断连，原始异常不得进入诊断', async t => {
	interrupted(t, [sse(final)], new TypeError('terminated ECONNRESET private', { cause: { code: 'SECRET_PRIVATE' } }));
	await assert.rejects(new OpenAIModelClient().respond(local, new AbortController().signal, ignore, ignore), error => {
		assert.ok(error instanceof ModelError);
		assert.equal(error.evidence.transport?.completedReceived, true);
		assert.equal(error.evidence.transport.transportErrorCode, undefined);
		assert.doesNotMatch(JSON.stringify(error.evidence), /private|PRIVATE|ECONNRESET/);
		return true;
	});
});
