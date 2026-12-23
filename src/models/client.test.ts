import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ModelError, OpenAIModelClient, type IModelResponse, type ModelOutputStart } from './client.ts';

/** 本地的流式服务：按顺序发出这些事件，end 时随后正常结束连接（不报错），否则一直挂着。发完调 sent。 */
async function respondWith(
	t: TestContext, events: readonly Record<string, unknown>[], end: boolean, signal = new AbortController().signal, outputs: ModelOutputStart[] = [], sent = () => {},
): Promise<IModelResponse> {
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		events.forEach((event, index) => response.write(`event: ${String(event['type'])}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`));
		if (end) response.end();
		sent();
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return new OpenAIModelClient().respond({
		connection: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test' },
		model: 'test', reasoningEffort: null, promptCacheKey: 'test', input: [], tools: [],
	}, signal, () => {}, output => outputs.push(output));
}

const REASONING = { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: '想一想' }] } };

test('输出了一部分时被中止：按中止报错，不交回半截输出', async t => {
	// 先输出完一段思考，之后不再发，等着被中止。服务发完再计时：openai 包第一次用到时才加载，从调用开始计时可能请求还没发出。
	const controller = new AbortController();
	await assert.rejects(respondWith(t, [REASONING], false, controller.signal, [], () => setTimeout(() => controller.abort(new Error('运行已停止')), 50)), /运行已停止/);
});

test('没收到响应完成就断开：开始输出的每一项都收完了才接受，有一项没收完按中途断开处理', async t => {
	// 有的兼容服务不发响应完成：每一项都收完了就接受。
	const done = { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '好', annotations: [] }] } };
	const whole = await respondWith(t, [done], true);
	assert.equal(whole.output.length, 1);
	// 只有思考、没有正文也没有工具调用：当作空回复，可重试。
	await assert.rejects(respondWith(t, [REASONING], true), /空回复/);
	// 思考收完了，正文写到一半连接就正常结束了：不交回只有思考的半截回复。
	const text = [
		{ type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } },
		{ type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', content_index: 0, delta: '写到一半' },
	];
	await assert.rejects(respondWith(t, [REASONING, ...text], true), /模型输出中途断开/);
});

test('响应完成但正文是空的：当作空回复报错，可重试', async t => {
	const empty = { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } };
	await assert.rejects(respondWith(t, [empty], true), error => {
		const failure = error as { code?: string; retryable?: boolean };
		return failure.code === 'empty_response' && failure.retryable === true;
	});
});

test('开始输出一项时说是思考、文字还是工具调用和工具名；不认识的项不说', async t => {
	const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '好', annotations: [] }] };
	const call = { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'write_file', arguments: '{"path":"a.md","content":"很长"}' };
	const search = { type: 'web_search_call', id: 'ws_1', status: 'completed' };
	const outputs: ModelOutputStart[] = [];
	const response = await respondWith(t, [
		{ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
		REASONING,
		{ type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
		{ type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', content_index: 0, delta: '好' },
		{ type: 'response.output_item.done', output_index: 1, item: message },
		{ type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '' } },
		{ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: call.arguments },
		{ type: 'response.output_item.done', output_index: 2, item: call },
		{ type: 'response.output_item.added', output_index: 3, item: search },
		{ type: 'response.output_item.done', output_index: 3, item: search },
	], true, undefined, outputs);
	assert.equal(response.output.length, 4);
	assert.deepEqual(outputs, [{ type: 'reasoning' }, { type: 'text' }, { type: 'call', name: 'write_file' }]);
});

test('服务返回错误状态：说明里状态码只写一次，没有内容时只写状态码；按状态判断能不能重试', async t => {
	const replies: [number, string][] = [
		[401, JSON.stringify({ error: { message: 'Incorrect API key provided' } })], [503, ''],
		[400, JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Invalid request' } })],
	];
	const server = createServer((_request, response) => {
		const [status, body] = replies.shift()!;
		response.writeHead(status, { 'content-type': 'application/json' });
		response.end(body);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	const request = () => new OpenAIModelClient().respond({
		connection: { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test' },
		model: 'test', reasoningEffort: null, promptCacheKey: 'test', input: [], tools: [],
	}, new AbortController().signal, () => {}, () => {});
	await assert.rejects(request(), { code: 'http_401', message: '模型服务返回 401：Incorrect API key provided', retryable: false });
	await assert.rejects(request(), { code: 'http_503', message: '模型服务返回 503', retryable: true });
	await assert.rejects(request(), { code: 'http_400', inputTooLong: true, retryable: false });
});

test('流里报响应失败：原因开头带着状态码的照状态码算能不能重试，没带的能重试', async t => {
	const failed = (message: string) => [{ type: 'response.failed', response: { id: 'r', object: 'response', status: 'failed', output: [], error: { code: 'server_error', message } } }];
	const rejected = '<400> InternalError.Algo.InvalidParameter: This text.format type is unavailable now';
	await assert.rejects(respondWith(t, failed(rejected), true), { code: 'response_failed', message: `模型响应失败：${rejected}`, retryable: false });
	await assert.rejects(respondWith(t, failed('<429> Too many requests'), true), { retryable: true });
	await assert.rejects(respondWith(t, failed('服务繁忙'), true), { retryable: true });
});

test('流式 response.failed 和 error 事件能保留仅由上游错误码指出的超窗', async t => {
	const error = { code: 'context_length_exceeded', message: 'Invalid request' };
	await assert.rejects(respondWith(t, [{ type: 'response.failed', response: { error } }], true), { inputTooLong: true });
	await assert.rejects(respondWith(t, [{ type: 'error', ...error }], true), { inputTooLong: true });
});

test('只认明确的输入超窗，普通 400、输出限制、鉴权、网络和限流错误不改变预算', () => {
	for (const [code, message] of [
		['http_400', 'unsupported json_schema'], ['http_400', 'max_output_tokens exceeds the maximum context length'],
		['http_400', 'Input exceeds 50 MB'], ['http_413', 'Payload Too Large'], ['http_401', 'context_length_exceeded'], ['http_429', 'input too long'],
		['response_failed', '<429> context_length_exceeded'], ['network', 'input too long'], ['context', '输入过长'],
	] as const) assert.equal(new ModelError(code, message, false).inputTooLong, false, message);
	for (const message of ['context_length_exceeded', 'prompt is too long', '输入超过模型上下文窗口', 'Your input exceeds the context window of this model.']) {
		assert.equal(new ModelError('http_400', message, false).inputTooLong, true, message);
	}
});

test('流里报错（error 事件）：原因原样带上，能重试', async t => {
	await assert.rejects(respondWith(t, [{ type: 'error', message: 'upstream reset' }], true), { code: 'stream_error', message: '模型服务报错：upstream reset', retryable: true });
});

test('流读到一半连接断了：按连接中断报错，能重试', async t => {
	// 网关重启时连接会在流读到一半断开，SDK 读流时直接抛出 undici 的 terminated，不会包成 APIConnectionError。
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		response.write(`event: response.output_item.added
data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } })}

`);
		setTimeout(() => response.socket?.destroy(), 30);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	await assert.rejects(new OpenAIModelClient().respond({
		connection: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test' },
		model: 'test', reasoningEffort: null, promptCacheKey: 'test', input: [], tools: [],
	}, new AbortController().signal, () => {}, () => {}), (error: unknown) => {
		const failure = error as { code?: string; retryable?: boolean; message?: string };
		return failure.code === 'network' && failure.retryable === true && /^连接模型服务中断：/.test(failure.message ?? '');
	});
});

test('请求打到算出来的完整地址：域名补 /v1/responses，完整地址原样，不再拼 /responses', async t => {
	const paths: string[] = [];
	const server = createServer((request, response) => {
		paths.push(request.url ?? '');
		response.writeHead(401, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ error: { message: 'no key' } }));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	const client = new OpenAIModelClient();
	const request = (baseUrl: string, endpointMode: 'auto' | 'exact') => client.respond({
		connection: { baseUrl, endpointMode, apiKey: 'test' },
		model: 'test', reasoningEffort: null, promptCacheKey: 'test', input: [], tools: [],
	}, new AbortController().signal, () => {}, () => {}).catch(() => undefined);
	await request(`http://127.0.0.1:${port}`, 'auto');
	await request(`http://127.0.0.1:${port}/api/v1`, 'auto');
	await request(`http://127.0.0.1:${port}/api/openai`, 'auto');
	await request(`http://127.0.0.1:${port}/api/openai`, 'exact');
	assert.deepEqual(paths, ['/v1/responses', '/api/v1/responses', '/api/openai', '/api/openai']);
});
