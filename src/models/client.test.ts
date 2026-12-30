import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ModelError, OpenAIModelClient, type DeltaListener, type IModelResponse, type ModelOutputStart } from './client.ts';

/** 本地的流式服务：按顺序发出这些事件，end 时随后正常结束连接（不报错），否则一直挂着。发完调 sent。 */
async function respondWith(
	t: TestContext, events: readonly Record<string, unknown>[], end: boolean, signal = new AbortController().signal, outputs: ModelOutputStart[] = [], sent = () => {},
	onDelta: DeltaListener = () => {}, sseType?: string | null, now?: () => number,
): Promise<IModelResponse> {
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		events.forEach((event, index) => {
			const name = sseType === undefined ? event['type'] : sseType;
			response.write(`${typeof name === 'string' ? `event: ${name}\n` : ''}data: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`);
		});
		if (end) response.end();
		sent();
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return new OpenAIModelClient(undefined, now).respond({
		connection: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test' },
		model: 'test', reasoningEffort: null, promptCacheKey: 'test', input: [], tools: [],
	}, signal, onDelta, output => outputs.push(output));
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
	assert.deepEqual((await respondWith(t, [REASONING], true)).output, [REASONING.item]);
	// 思考收完了，正文写到一半连接就正常结束了：不交回只有思考的半截回复。
	const text = [
		{ type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } },
		{ type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', content_index: 0, delta: '写到一半' },
	];
	await assert.rejects(respondWith(t, [REASONING, ...text], true), /模型输出中途断开/);
});

const empty = { type: 'message', id: 'msg_1', role: 'assistant', content: [] };
const text = { ...empty, content: [{ type: 'output_text', text: '写完了' }] };
const call = { type: 'function_call', name: 'send_message', call_id: 'call1', arguments: '{"text":"汇报"}' };
const done = (output_index: number, item: object) => ({ type: 'response.output_item.done', output_index, item });
const completed = (output: object[]) => ({ type: 'response.completed', response: { status: 'completed', output,
	usage: { input_tokens: 100, output_tokens: 17, input_tokens_details: { cached_tokens: 45 } } } });

test('流式输出计时：首个思考、消息或调用开始，含后续多项；只读两次时钟，不因增量或收尾重置', async t => {
	const added = (output_index: number, item: object) => ({ type: 'response.output_item.added', output_index, item });
	const reasoning = REASONING.item;
	for (const items of [[reasoning, text, call], [text, call], [call]]) {
		const reads: number[] = [];
		const outputs: ModelOutputStart[] = [];
		const clock = () => { reads.push(outputs.length); return reads.length === 1 ? 0 : 2500.6; };
		const events = items.flatMap((item, i) => [added(i, item), done(i, item)]);
		const response = await respondWith(t, [...events, completed(items)], true, undefined, outputs, undefined, undefined, null, clock);
		assert.deepEqual(reads, [0, items.length]);
		assert.equal(response.outputDurationMs, 2501);
	}
	const reads: number[] = [];
	let now = 1000;
	const delta = { type: 'response.output_text.delta', output_index: 0, delta: '好' };
	const response = await respondWith(t, [added(0, empty), ...Array(500).fill(delta), completed([text])], true, undefined, [], undefined,
		() => { now += 2; }, undefined, () => { reads.push(now); return now; });
	assert.deepEqual(reads, [1000, 2000]);
	assert.equal(response.outputDurationMs, 1000);
});

test('遗漏 added 时首个非空增量兜底；思考、摘要、拒绝和工具参数均可计时', async t => {
	for (const [type, item] of [
		['response.output_text.delta', text], ['response.refusal.delta', text], ['response.function_call_arguments.delta', call],
		['response.reasoning_text.delta', REASONING.item], ['response.reasoning_summary_text.delta', REASONING.item],
	] as const) {
		const times = [123, 623];
		const delta = { type, delta: 'a', output_index: 0 };
		const outputs: ModelOutputStart[] = [];
		const result = await respondWith(t, [{ ...delta, delta: '  ' }, delta, delta, completed([item])], true, undefined, outputs, undefined, undefined, null, () => times.shift()!);
		assert.deepEqual(outputs, [{ type: item.type === 'reasoning' ? 'reasoning' : item.type === 'function_call' ? 'call' : 'text' }], type);
		assert.equal(result.outputDurationMs, 500, type);
		assert.equal(times.length, 0);
	}
});

test('仅有创建、进行中、空白、完整项或终态时，不推测正在输出或正在思考', async t => {
	const outputs: ModelOutputStart[] = [];
	await respondWith(t, [
		{ type: 'response.created' }, { type: 'response.in_progress' },
		{ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '  ' }, REASONING,
		{ type: 'response.output_text.delta', output_index: 1, delta: '\n' }, done(1, text),
		{ type: 'response.function_call_arguments.done', output_index: 2, arguments: call.arguments }, completed([REASONING.item, text, call]),
	], true, undefined, outputs);
	assert.deepEqual(outputs, []);
});

test('创建、空增量、done 不作起点；无终态、隐藏思考、成批返回的短窗口不报速度', async t => {
	const delta = { type: 'response.output_text.delta', output_index: 0, delta: '好' };
	const response = completed([text]).response;
	const timed = (events: object[], ms = 500) => {
		let count = 0;
		return respondWith(t, events as Record<string, unknown>[], true, undefined, [], undefined, undefined, null, () => count++ * ms);
	};
	for (const events of [
		[{ type: 'response.created' }, { type: 'response.in_progress' }, { ...delta, delta: '' }, done(0, text), completed([text])],
		[{ type: 'response.function_call_arguments.done', output_index: 0, arguments: call.arguments }, completed([call])],
		[delta, done(0, text)], [completed([text])],
		[REASONING, { ...delta, output_index: 1 }, completed([REASONING.item, text])],
		[delta, { type: 'response.completed', response: { ...response, usage: { output_tokens: 100, output_tokens_details: { reasoning_tokens: 90 } } } }],
	]) assert.equal((await timed(events)).outputDurationMs, undefined);
	assert.equal((await timed([delta, completed([text])], 49.9)).outputDurationMs, undefined);
	assert.equal((await timed([delta, completed([text])], 50)).outputDurationMs, 50);
});

test('兼容只有 data 类型或只有 SSE 事件名的成功终态', async t => {
	for (const [dataType, sseType] of [['response.completed', null], [undefined, 'response.completed']] as const) {
		const finished = completed([text]);
		const response = await respondWith(t, [{ ...finished, type: dataType }], true, undefined, undefined, undefined, undefined, sseType);
		assert.deepEqual(response.output, [text]);
	}
});

test('空消息、思考、空列表及带可选 phase 的终态都保留原始项和用量', async t => {
	for (const items of [[], [empty], [REASONING.item], [REASONING.item, empty], [{ ...empty, phase: 'final_answer' }],
		[{ ...empty, content: [{ type: 'output_text', text: '  ' }] }]]) {
		const response = await respondWith(t, [completed(items)], true);
		assert.deepEqual(response.output, items);
		assert.deepEqual(response.usage, { inputTokens: 100, cachedTokens: 45, outputTokens: 17 });
		assert.equal(response.diagnostics?.completed, true);
		assert.equal(response.diagnostics?.textLength, 0);
	}
	const solo = await respondWith(t, [done(0, empty)], true);
	assert.deepEqual(solo.output, [empty]);
	assert.equal(solo.diagnostics?.completed, false);
	assert.equal(solo.usage, undefined);
});

test('最终列表补齐缺失的正文和调用，保留逐项结果、顺序、phase，调用只交一次', async t => {
	const partial = { type: 'response.output_item.added', output_index: 1, item: { ...empty, status: 'in_progress' } };
	const joined = await respondWith(t, [REASONING, partial, completed([REASONING.item, text, call])], true);
	assert.deepEqual(joined.output, [REASONING.item, text, call]);
	assert.deepEqual(joined.diagnostics, { completed: true, doneItems: 1, finalItems: 3, messages: 1, calls: 1, reasoning: 1, refusals: 0, textLength: 3 });
	assert.deepEqual((await respondWith(t, [done(0, call), done(0, call), completed([call])], true)).output, [call]);
	const body = { ...text, phase: 'commentary' };
	for (const final of [[], [empty], [text, call]]) {
		const result = await respondWith(t, [done(1, call), done(0, body), completed(final)], true);
		assert.deepEqual(result.output, [body, call]);
	}
});

test('最终列表省略或清空思考时保留逐项交付的加密思考、摘要及消息阶段', async t => {
	const thinking = { ...REASONING.item, encrypted_content: 'already complete' };
	const finalText = { ...text, phase: 'final_answer' };
	for (const final of [[{ ...thinking, encrypted_content: null, summary: [] }, { ...text, phase: null }], [text]]) {
		const response = await respondWith(t, [done(0, thinking), done(1, finalText), completed(final)], true);
		assert.deepEqual(response.output, [thinking, finalText]);
	}
	const joined = await respondWith(t, [
		{ type: 'response.output_item.added', output_index: 0, item: { ...thinking, encrypted_content: 'partial' } },
		done(0, thinking), completed([call]),
	], true);
	assert.deepEqual(joined.output, [thinking, call]);
});

test('结构化拒绝通过文字流展示并保留原始内容，诊断不含回复', async t => {
	const refusal = { ...empty, content: [{ type: 'refusal', refusal: '无法处理' }] };
	const deltas: string[] = [];
	const result = await respondWith(t, [
		{ type: 'response.refusal.delta', output_index: 0, delta: '无法处理' }, done(0, refusal), completed([refusal]),
	], true, undefined, [], undefined, (kind, delta) => deltas.push(`${kind}:${delta}`));
	assert.deepEqual(deltas, ['text:无法处理']);
	assert.deepEqual(result.output, [refusal]);
	assert.equal(result.diagnostics?.refusals, 1);
	assert.doesNotMatch(JSON.stringify(result.diagnostics), /无法处理/);
});

test('空连接、未结束的正文与工具调用、冲突的工具参数不能静默结束或执行', async t => {
	const arg = { type: 'response.function_call_arguments.delta', delta: '{"text":', output_index: 1 };
	const partial = { type: 'response.output_text.delta', delta: '开头', output_index: 0 };
	for (const events of [[], [{ type: 'response.created', response: {} }], [REASONING, arg], [REASONING, arg, completed([REASONING.item])],
		[partial, completed([])], [partial, completed([empty])], [done(0, { ...text, status: 'incomplete' })],
		[completed([{ ...call, status: 'in_progress' }])], [done(0, call), completed([{ ...call, arguments: '{}' }])],
		[completed([call, call])], [done(0, call), completed([text])], [completed([{ type: 'function_call' }])],
		[REASONING, arg, completed([REASONING.item, { ...call, arguments: '' }])],
		[done(0, { ...call, arguments: '{"text":' })], [done(0, call), done(0, { ...call, name: 'other' })]]) {
		await assert.rejects(respondWith(t, events, true), { code: 'stream_incomplete', retryable: true });
	}
});

test('失败和不完整的响应即使有完整输出项也报错，内容过滤不会反复请求', async t => {
	for (const type of ['response.incomplete', 'response.completed']) {
		for (const reason of ['content_filter', 'max_output_tokens']) {
			const event = { type, response: { status: 'incomplete', incomplete_details: { reason }, output: [call] } };
			await assert.rejects(respondWith(t, [done(0, call), event], true), { code: 'response_incomplete', retryable: false });
		}
	}
	await assert.rejects(respondWith(t, [done(0, call), { type: 'response.completed', response: { status: 'failed', output: [] } }], true), { code: 'response_failed' });
});

test('响应事件顶层 error 优先于同一事件及后续的完整工具调用', async t => {
	for (const [type, data] of [
		['response.created', { response: { status: 'queued' } }],
		['response.output_item.done', { output_index: 0, item: call }],
		['response.completed', { response: { status: 'completed', output: [call] } }],
	] as const) {
		await assert.rejects(respondWith(t, [{ type, ...data, error: { code: 'insufficient_quota' } }, completed([call])], true),
			(error: unknown) => error instanceof ModelError && error.category === 'quota' && !error.retryable);
	}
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
		[422, JSON.stringify({ error: { param: 'prompt_cache_options', usage: { input_tokens_details: { cache_write_tokens: 7 } } } })],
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
	await assert.rejects(request(), { code: 'http_401', message: '上游拒绝请求（HTTP 401）', retryable: false });
	await assert.rejects(request(), { code: 'http_503', message: '模型服务暂时不可用（HTTP 503）', retryable: true });
	await assert.rejects(request(), { code: 'http_400', inputTooLong: true, retryable: false });
	await assert.rejects(request(), (error: unknown) => error instanceof ModelError && error.evidence.parameter === 'prompt_cache_options'
		&& error.usage?.cacheWriteTokens === 7 && error.usage.inputTokens === undefined);
});

test('流内三种失败事件按结构化错误码识别超限和来源，说明文字不参与', async t => {
	const message = '<400> 11115 context_length_exceeded 100001 tokens > 100000 maximum';
	const failed = (type: string, error: object) => type === 'error'
		? { type, error } : { type, response: { status: 'failed', error, output: [] } };
	for (const type of ['response.failed', 'response.completed', 'error']) {
		const source = type === 'error' ? 'event.error' : type;
		await assert.rejects(respondWith(t, [failed(type, { message })], true), (error: unknown) => error instanceof ModelError
			&& error.category === 'stream_failure' && error.retryable && error.evidence.httpStatus === 200 && !error.message.includes('100000'));
		for (const detail of [message, '', '未知', '<503> insufficient_quota']) {
			await assert.rejects(respondWith(t, [failed(type, { code: 'context_length_exceeded', message: detail })], true),
				(error: unknown) => error instanceof ModelError && error.inputTooLong && !error.retryable && error.basis === `${source}.error.code`);
		}
	}
	await assert.rejects(respondWith(t, [{ type: 'error', code: 'context_length_exceeded' }], true), { basis: 'event.error.code' });
	await assert.rejects(respondWith(t, [{ type: 'error', status_code: 503, retryable: true,
		error: { http_status: 409, retryable: false, code: 'rate_limit_exceeded' } }], true), (error: unknown) => {
		assert.ok(error instanceof ModelError);
		assert.equal(error.category, 'conflict');
		assert.equal(error.retryable, false);
		assert.equal(error.evidence.conflictingRetry, true);
		assert.deepEqual(error.evidence.reportedStatuses, [{ status: 409, source: 'event.error.error.http_status' }, { status: 503, source: 'event.error.status_code' }]);
		return true;
	});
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
		return failure.code === 'stream_incomplete' && failure.retryable === true;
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

test('快速模式的发送档位与上游实报独立，缺报和任意文本不补值', async t => {
	const bodies: Record<string, unknown>[] = [];
	const cases = [{ response: { service_tier: 'default' } }, { response: {} }, { response: { service_tier: 'priority' } },
		{ response: { service_tier: 'untrusted text' } }, { response: { service_tier: 'fast' }, failed: true }];
	const server = createServer(async (incoming, outgoing) => {
		const chunks = [];
		for await (const chunk of incoming) chunks.push(chunk);
		bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
		const { response, failed } = cases[bodies.length - 1]!;
		const type = failed ? 'response.failed' : 'response.completed';
		outgoing.writeHead(200, { 'content-type': 'text/event-stream' });
		outgoing.end(`event: ${type}
data: ${JSON.stringify({ type, response: { ...response, status: failed ? 'failed' : 'completed', output: [] } })}

`);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const client = new OpenAIModelClient();
	const request = (serviceTier?: 'priority') => client.respond({
		connection: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 'test' },
		model: 'test', reasoningEffort: null, promptCacheKey: 'test', input: [], tools: [], serviceTier,
	}, new AbortController().signal, () => {}, () => {});
	assert.equal((await request('priority')).serviceTier, 'default');
	assert.equal((await request('priority')).serviceTier, undefined);
	assert.equal((await request()).serviceTier, 'priority');
	assert.equal((await request()).serviceTier, undefined);
	await assert.rejects(request('priority'), error => error instanceof ModelError && error.responseServiceTier === 'fast');
	assert.deepEqual(bodies.map(body => body.service_tier), ['priority', 'priority', undefined, undefined, 'priority']);
	assert.ok(!('service_tier' in bodies[2]!));
});

test('缓存用量和对比结果只接收白名单字段，缺报、零和无效值分开', async t => {
	const read = (details: object, diagnostic: unknown) => respondWith(t, [{ type: 'response.completed', response: {
		id: 'resp_last', status: 'completed', output: [text], prompt_cache_diagnostics: diagnostic,
		usage: { input_tokens: 1300, input_tokens_details: details, output_tokens: 100 },
	} }], true);
	const full = await read({ cached_tokens: 750, cache_write_tokens: 500, cache_write_tokens_details: { ttl_30m_tokens: 500, ttl_12h_tokens: 0 } }, {
		type: 'cache_miss', reason: 'text_format_changed', comparison_reusable_tokens: 1100, cache_missed_tokens: 350, message: 'sk-do-not-copy',
	});
	assert.equal(full.responseId, 'resp_last');
	assert.deepEqual(full.usage, { inputTokens: 1300, cachedTokens: 750, cacheWriteTokens: 500, cacheWrite30mTokens: 500, cacheWrite12hTokens: 0, plainInputTokens: 50, outputTokens: 100 });
	assert.deepEqual(full.cacheDiagnostic, { type: 'cache_miss', reason: 'text_format_changed', reusableTokens: 1100, missedTokens: 350 });
	const absent = await read({ cached_tokens: 0, cache_write_tokens: -1, cache_write_tokens_details: { ttl_30m_tokens: '0', ttl_12h_tokens: 0.5 } }, { type: 'cache_miss', reason: 'sk-secret', cache_missed_tokens: -1 });
	assert.deepEqual(absent.cacheDiagnostic, { type: 'cache_miss' });
	assert.deepEqual(absent.usage, { inputTokens: 1300, cachedTokens: 0, outputTokens: 100 });
	assert.equal((await read({ cached_tokens: 0, cache_write_tokens: 0 }, { type: 'cache_hit' })).usage?.plainInputTokens, 1300);
	assert.equal((await read({ cached_tokens: 1100, cache_write_tokens: 500 }, null)).usage?.plainInputTokens, undefined);
	assert.equal((await read({ cache_write_tokens: 500 }, null)).usage?.plainInputTokens, undefined);
});

test('生成思考明细：0、缺失和非法值不同；不从总输出扣除，也不替网关改写矛盾实报', async t => {
	for (const [value, expected] of [[0, 0], [12, 12], [18, 18], [-1, undefined], [3.2, undefined], [null, undefined], ['7', undefined], [2 ** 53, undefined]] as const) {
		const event = completed([text]);
		const response = await respondWith(t, [{ ...event, response: { ...event.response,
			usage: { ...event.response.usage, output_tokens_details: { reasoning_tokens: value } } } }], true);
		assert.equal(response.usage?.reasoningTokens, expected);
		assert.equal(response.usage?.outputTokens, 17);
	}
});
