import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RuntimeLog } from '../common/runtimeLog.ts';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { ModelConfig } from '../models/config.ts';
import { addAi, temporaryDirectory, testRuntime } from '../testing.ts';
import { searchableItemText } from '../tools/chat/searchHistory.ts';

// 经过 SDK 和真实响应收集逻辑，避免直接返回空数组的假客户端绕开完整性判定。
test('私聊已发送后静默结束，运行中新到的消息单独处理，拒绝原样回放且只统计一次用量', async t => {
	const inputs: Record<string, unknown>[][] = [];
	const directory = temporaryDirectory(t);
	const log = new RuntimeLog(directory);
	const refusal = { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'refusal', refusal: '拒绝说明' }] };
	const thought = { type: 'reasoning', summary: [{ type: 'summary_text', text: '思考摘要' }] };
	const server = createServer(async (request, response) => {
		let body = '';
		request.setEncoding('utf8');
		for await (const part of request) body += part;
		inputs.push(JSON.parse(body).input);
		const call = { type: 'function_call', call_id: 'c1', name: 'send_message', arguments: JSON.stringify({ target_name: peer.name, target: peer.memberId, text: '私聊汇报' }) };
		if (inputs.length === 2) send('后续问题');
		const output = inputs.length === 1 ? [thought, call] : inputs.length === 2 ? [thought] : inputs.length === 3 ? [refusal] : [];
		const events = [
			// 工具调用只在完成事件中出现，第一次请求的逐项事件只含思考。
			...inputs.length === 1 ? [{ type: 'response.output_item.done', output_index: 0, item: thought }] : [],
			{ type: 'response.completed', response: { status: 'completed', output,
				usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 110 }, output_tokens: 7 } } },
		];
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		response.end();
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const { port } = server.address() as AddressInfo;
	const models = new ModelConfig(() => ({
		defaultModel: { provider: 'test', model: 'fake' },
		providers: [{ id: 'test', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test', models: [{ model: 'fake' }] }],
	}));
	const runtime = testRuntime(t, { models, log });
	t.after(() => runtime.close());
	const peer = runtime.members.createHuman('张三');
	const { memberId } = addAi(runtime, '沈安');
	const send = (text: string) => runtime.messages.send(peer.memberId, { kind: 'direct', memberId }, text);
	runtime.runs.start();
	send('请汇报');
	await runtime.runs.idle();
	assert.equal(inputs.length, 3);
	assert.deepEqual(inputs[1]!.at(-1), { type: 'function_call_output', call_id: 'c1', output: 'Sent' });
	assert.match(JSON.stringify(inputs[2]!.at(-1)), /后续问题/);
	assert.equal(runtime.db.get<{ n: number }>('SELECT COUNT(*) n FROM messages WHERE sender_member_id = ?', memberId)?.n, 1);
	assert.equal(runtime.timeline.hasPendingWake(memberId), false);
	assert.equal(runtime.runs.stopReason(memberId), undefined);
	const last = runtime.timeline.all(memberId).at(-1)!;
	assert.equal(last.contextState, 'visible');
	assert.equal(searchableItemText(last), '拒绝说明');
	const overview = runtime.memberPage.overview(new Set([memberId]))[0]!;
	assert.ok(overview.type === 'ai');
	assert.equal(overview.lastResult?.text, '拒绝说明');
	send('无需回复');
	await runtime.runs.idle();
	assert.equal(inputs.length, 4);
	assert.deepEqual(inputs[3]!.filter(item => item['role'] === 'assistant'), [refusal]);
	assert.equal(inputs[3]!.filter(item => item['type'] === 'reasoning').length, 1);
	assert.deepEqual(runtime.timeline.all(memberId).filter(item => item.contextState === 'unreturned').map(item => item.kind === 'model_output' && item.output.type), ['reasoning', 'message']);
	assert.deepEqual(runtime.runs.list(memberId).map(run => [run.status, run.requestCount, run.inputTokens, run.cachedTokens, run.outputTokens]), [
		['completed', 1, 200, 110, 7], ['completed', 1, 200, 110, 7], ['completed', 2, 400, 220, 14],
	]);
	assert.equal(runtime.runs.stopReason(memberId), undefined);
	assert.equal(runtime.runs.hasPendingWake(memberId), false);
	await log.close();
	const logs = readFileSync(join(directory, 'logs', 'runtime.log'), 'utf8');
	assert.match(logs, /"attempt":1/);
	assert.match(logs, /"refusals":1/);
	assert.doesNotMatch(logs, /思考摘要|拒绝说明|私聊汇报|后续问题|无需回复/);
});
