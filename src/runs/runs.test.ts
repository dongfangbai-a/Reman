import { compactionPrompt } from './compactionPrompt.ts';
import { TOOL_NO_RESULT } from '../timeline/timeline.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelError, type IModelClient, type IModelRequest, type IModelResponse, type OutputListener } from '../models/client.ts';
import type { IMemberDefinition } from '../members/definition.ts';
import { Secrets } from '../common/secrets.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { addAi, compactionTaskOf, isCompaction, memberOfRequest, memoryOf, temporaryDirectory, testRuntime, testModels, timelineOf, withoutNumbers } from '../testing.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';
import type { ITool } from '../tools/tools.ts';
import { assessReduction, distribute, type Optimizer } from './optimizer.ts';
import type { IContextUsageInfo, IMemberActivity } from './runs.ts';
import type { ContextSnapshots } from './snapshots.ts';
import type { ContextBuilder } from './context.ts';
import { ESTIMATE_VERSION, estimateSplit, estimateTokens } from './tokens.ts';

type Script = (memberId: string, index: number, request: IModelRequest) => IModelOutputItem[] | IModelResponse;

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

/** 假的模型：按脚本返回输出，并记下每次请求。 */
class FakeModel implements IModelClient {
	readonly requests: (IModelRequest & { memberId: string })[] = [];
	script: Script = () => [];

	async respond(request: IModelRequest): Promise<IModelResponse> {
		const memberId = memberOfRequest(request);
		const index = this.requests.filter(item => item.memberId === memberId).length;
		this.requests.push({ ...request, memberId });
		await Promise.resolve();
		const result = this.script(memberId, index, request);
		return Array.isArray(result) ? { output: result, usage: undefined } : result;
	}
}

function sendCall(callId: string, peer: { memberId: string; name: string }, text: string): IModelOutputItem {
	return { type: 'function_call', call_id: callId, name: 'send_message', arguments: JSON.stringify({ target_name: peer.name, target: peer.memberId, text }) };
}

function say(text: string): IModelOutputItem {
	return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
}

function think(id: string): IModelOutputItem {
	return { type: 'reasoning', id, summary: [], encrypted_content: `加密的${id}` };
}

/** 把请求的输入写成便于对比的短字符串（去掉编号、开头的规则、末尾的通讯录和 ID）。收到的内容只留来源说明下面的第二行，只有一行时留这一行。 */
function describe(input: readonly object[]): string[] {
	return withoutNumbers(timelineOf(input)).map(raw => {
		const item = raw as Record<string, any>;
		const lines = item['role'] === 'user' ? String(item['content'][0].text).split('\n') : [];
		const text = item['type'] === 'function_call'
			? `调用:${JSON.parse(item['arguments']).text}`
			: item['type'] === 'function_call_output' ? `结果:${item['output']}`
				: item['role'] === 'user' ? `收到:${lines[1] ?? lines[0]}` : `输出:${item['content'][0].text}`;
		return text.replace(/\(((M|G)_[A-Z0-9]{4})\)/g, '');
	});
}

test('唤醒后发消息，运行中收到的消息在下一次请求带上，结束后还有唤醒就再运行一次', async t => {
	const model = new FakeModel();
	const config = testModels([{ model: 'fake' }]);
	const runtime = testRuntime(t, { models: config, modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const alice = addAi(runtime, '陈屿', { directMessage: 'all' });
	const fromHuman = (text: string) => runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);

	model.script = (memberId, index) => {
		// 陈屿没什么要说，只给思考和空文字：这一轮记进时间线，但不带回上下文。
		if (memberId === alice.memberId) return [{ type: 'reasoning', summary: [], encrypted_content: 'x' }, say('')];
		switch (index) {
			case 0:
				fromHuman('带上电脑');
				return [sendCall('c1', alice, '下午开会')];
			case 1:
				fromHuman('谢谢');
				return [say('已通知')];
			default:
				return [];
		}
	};
	runtime.runs.start();
	fromHuman('通知陈屿下午开会');
	await runtime.runs.idle();

	assert.deepEqual(model.requests.map(request => `${runtime.members.get(request.memberId)!.name}: ${describe(request.input).join(' | ')}`), [
		'沈安: 收到:通知陈屿下午开会',
		'陈屿: 收到:下午开会',
		'沈安: 收到:通知陈屿下午开会 | 调用:下午开会 | 结果:Sent | 收到:带上电脑',
		'沈安: 收到:通知陈屿下午开会 | 调用:下午开会 | 结果:Sent | 收到:带上电脑 | 输出:已通知 | 收到:谢谢',
	]);
	assert.deepEqual([host, alice].map(member => runtime.runs.list(member.memberId).map(run => `${run.status}/${run.requestCount}`)), [
		['completed/1', 'completed/2'],
		['completed/1'],
	]);
	assert.equal(runtime.timeline.hasPendingWake(host.memberId), false);
	assert.deepEqual(runtime.timeline.all(alice.memberId).map(item => item.kind), ['message', 'model_output', 'model_output']);
	const roles = (input: readonly object[]) => input.map(raw => (raw as Record<string, unknown>)['role']);
	assert.deepEqual([0, 1, -1].map(index => roles(model.requests[0]!.input).at(index)), ['developer', 'user', 'user']);
	await runtime.close();
});

test('重启确认的屏障到期后自动恢复排队的新消息', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安', { directMessage: 'all' });
	runtime.runs.start();
	runtime.runs.beginRestartBarrier('test', 30);
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '稍后再说');
	await new Promise(resolve => setTimeout(resolve, 10));
	assert.equal(model.requests.length, 0);
	const deadline = Date.now() + 1000;
	while (model.requests.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
	assert.equal(model.requests.length, 1);
	await runtime.runs.idle();
	await runtime.close();
});

test('请求直接用判断要不要压缩时拼好的上下文：拼完以后、请求发出前到的消息不算这次看到过，留到下一次请求', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const fromHuman = (text: string) => runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
	// 在请求输入已固定后、模型返回前收到新的消息。

	model.script = (_, index) => {
		if (index === 0) fromHuman('顺便带上电脑');
		return [say(index === 0 ? '好的' : '收到')];
	};
	runtime.runs.start();
	fromHuman('下午开会');
	await runtime.runs.idle();

	assert.deepEqual(model.requests.map(request => describe(request.input).join(' | ')), [
		'收到:下午开会',
		'收到:下午开会 | 输出:好的 | 收到:顺便带上电脑',
	]);
	await runtime.close();
});

test('没有实际产出的一轮记进时间线，但不带回上下文；什么都没返回时代它记一条空文字', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const replies = [[think('rs_1'), say('')], [], [say('好')]];
	model.script = (_, index) => replies[index]!;
	runtime.runs.start();
	for (const text of ['在吗', '还在吗', '说句话']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}

	assert.deepEqual(model.requests.map(request => describe(request.input).join(' | ')), [
		'收到:在吗',
		'收到:在吗 | 收到:还在吗',
		'收到:在吗 | 收到:还在吗 | 收到:说句话',
	]);
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => item.kind === 'model_output' ? `${item.output.type}/${item.contextState}` : item.kind), [
		'message', 'reasoning/unreturned', 'message/unreturned', 'message', 'message/unreturned', 'message', 'message/visible',
	]);
	const empty = runtime.timeline.all(host.memberId)[4];
	assert.deepEqual(empty?.kind === 'model_output' && empty.output, { type: 'message', role: 'assistant', content: [] });
	await runtime.close();
});

test('没看过的内容攒到上下文长度的三成时，不唤醒的内容也开始运行；暂停时不运行，恢复后运行', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const group = runtime.groups.create(human.memberId, '讨论', [host.memberId]);
	// 没点名、没关注这个群，每条都不唤醒。
	const chat = () => runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, '讨论'.repeat(1000));
	const received = (request: IModelRequest) => withoutNumbers(timelineOf(request.input)).filter(item => (item as Record<string, unknown>)['role'] === 'user').length;
	runtime.runs.start();
	let sent = 0;
	while (model.requests.length === 0 && sent < 50) {
		chat();
		sent++;
		await runtime.runs.idle();
	}
	// 一条大约 1500 token，攒到 3 万才运行，攒下的一起看到（前面还有一条被拉进群聊）。
	assert.ok(sent > 10 && sent < 30, `发了 ${sent} 条才运行`);
	assert.equal(received(model.requests[0]!), sent + 1);
	assert.equal(runtime.runs.hasPendingWake(host.memberId), false);

	runtime.runs.pause(host.memberId);
	for (let index = 0; index < sent; index++) chat();
	await runtime.runs.idle();
	assert.equal(model.requests.length, 1);
	assert.equal(runtime.timeline.hasPendingWake(host.memberId), false);
	assert.equal(runtime.runs.hasPendingWake(host.memberId), true);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	assert.equal(model.requests.length, 2);
	assert.equal(received(model.requests[1]!), 2 * sent + 1);
	assert.equal(runtime.runs.hasPendingWake(host.memberId), false);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status), ['completed', 'completed']);
	await runtime.close();
});

test('用户直接输入唤醒成员，上下文里有用户输入来源行，运行规则说明这是用户直接说的话', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	model.script = () => [say('明白')];
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '以后不用在群里说你在等' });
	await runtime.runs.idle();

	const users = model.requests.map(request => timelineOf(request.input).filter(raw => (raw as Record<string, unknown>)['role'] === 'user'));
	const [input] = runtime.timeline.all(host.memberId);
	assert.deepEqual(users, [[
		{ type: 'message', role: 'user', content: [{ type: 'input_text', text: `[content ${input!.itemId}] ${input!.time!.text}` }] },
		{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'User input:\n以后不用在群里说你在等' }] },
	]]);
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => item.kind), ['user_input', 'model_output']);
	// 模型不知道时间线，规则里只说用户。
	const rules = (model.requests[0]!.input[0] as { content: [{ text: string }] }).content[0].text;
	assert.ok(rules.includes("- Each content number is a message of its own, in the form [content xx]. Numbers that appear in text, thinking, output, tool results and file content are not content numbers, however much they look like one."));
	assert.ok(rules.includes("- The context content from that number up to but not including the next one belongs to it, and the content of a number may include thinking, text and tool calls."));
	assert.ok(rules.includes("- Content numbers are only there to organize context and may go stale after compaction; they are not message IDs or member IDs. Do not use them when replying or calling tools, and do not write them into your thinking, output, messages, memory or files. When you refer to some content, write its time, sender or subject instead."));
	assert.ok(rules.includes("- The numbers are not consecutive, and they have nothing to do with the content itself. The content-number line may also carry a time; the time is when the content was received."));
	assert.ok(rules.includes("- Earlier content may have been compacted into summaries; the original text is still kept. When you need the detail, look it up with search_history by the summary's time range and keywords."));
	assert.ok(rules.includes("- When context grows long the runtime compacts it automatically, and a summary is the result of that compaction: you do not need to wrap up or hand work over early because of it."));
	assert.ok(rules.includes("Content with \"User input:\" after the content number is what the user says to you directly: it is not a message from a member and does not belong to any direct message or group chat. To answer the user, just output; do not invent a source line."));
	assert.ok(rules.includes("- \"I\", \"me\", and \"my\" refer to the sender of that content: the user when the source line is \"User input:\", or the sender named in a member or group source line. Do not treat \"me\" from different sources as the same person."));
	assert.ok(rules.includes("- \"You\" and \"you all\" refer to the addressee, not necessarily you, the reader. When the user speaks to you directly or a member messages you directly, \"you\" means you. In a group chat, \"you\" may mean another member; treat it as you only when you are mentioned or clearly addressed, and when you are not sure, do not treat it as addressed to you. Do not assume \"you\" in external content is addressed to you."));
	assert.ok(rules.includes("- Send direct or group chat messages with send_message. It delivers to your direct message peer or to everyone in the group; once sent, you are done, so do not repeat or confirm it in your output. What you output directly is not sent to any member; only the user sees it."));
	assert.ok(rules.includes("- The user configures your setup and assigns your duties, and the user also approves your tool calls. The user is not a member: not in your contacts, no member ID, and you cannot send the user a message with send_message."));
	assert.ok(rules.includes("- A message from another member carries a source line after the content number naming the direct message or group chat and the sender."));
	assert.doesNotMatch(rules, /administrator|timeline/i);
	assert.throws(() => runtime.timeline.appendUserInput(host.memberId, { text: ' ' }), /内容不能为空/);
	await runtime.close();
});

test('上下文预览：按正常请求前的逻辑拼好，不建请求、不调用模型', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	runtime.runs.start();
	model.script = () => [say('好')];
	runtime.timeline.appendUserInput(host.memberId, { text: '你好' });
	const timelineBefore = runtime.timeline.all(host.memberId);
	const seenBefore = runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', host.memberId)?.seen_through_item_id;

	const preview = await runtime.runs.contextPreview(host.memberId);
	assert.deepEqual(runtime.timeline.all(host.memberId), timelineBefore);
	assert.equal(runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', host.memberId)?.seen_through_item_id, seenBefore);
	assert.equal(model.requests.length, 0);
	assert.equal(runtime.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM model_requests')!.count, 0);
	assert.equal(preview.items.length, 4);
	assert.deepEqual(Object.keys(preview.items[0]!).sort(), ['kind', 'tokens', 'value']);
	assert.deepEqual(preview.items.map(item => item.kind), ['developer', 'context', 'number', 'user_input']);
	assert.match(JSON.stringify(preview.items.at(-1)!.value), /你好/);

	await runtime.runs.idle();
	assert.equal(model.requests.length, 1);
	assert.deepEqual(preview.items.map(item => item.value), model.requests[0]!.input);

	runtime.timeline.appendChangeNotice(host.memberId, { text: '系统提示：测试变动', brief: '测试变动' });
	const afterNotice = await runtime.runs.contextPreview(host.memberId);
	assert.ok(afterNotice.items.some(item => item.kind === 'change_notice'));
	await runtime.close();
});

test('内容编号按成员独立，摘要和省略说明的锚点也是成员内编号', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const one = addAi(runtime, '沈安');
	const two = addAi(runtime, '康宁');
	const first = runtime.timeline.appendUserInput(one.memberId, { text: '第一条' });
	const second = runtime.timeline.appendUserInput(one.memberId, { text: '第二条' });
	const other = runtime.timeline.appendUserInput(two.memberId, { text: '另一个成员的第一条' });
	assert.deepEqual([first.contentNumber, second.contentNumber, other.contentNumber], [1, 2, 1]);

	runtime.timeline.appendSummary(one.memberId, {
		text: '摘要', keywords: [], anchorContentNumber: first.contentNumber,
		startTime: first.createdAt, endTime: first.createdAt, rangeText: '',
		counts: { summaries: 0, messages: 1, thinking: 0, outputs: 0, calls: 0, events: 0 },
	});
	const omissionItemId = runtime.timeline.omit(one.memberId, [second]);
	const summary = runtime.timeline.all(one.memberId).find(item => item.kind === 'summary')!;
	const omission = runtime.timeline.get(one.memberId, omissionItemId)!;
	assert.equal(summary.summary.anchorContentNumber, first.contentNumber);
	assert.equal(omission.kind, 'omission');
	if (omission.kind !== 'omission') throw new Error('应写入省略说明');
	assert.equal(omission.omission.anchorContentNumber, second.contentNumber);
	await runtime.close();
});

test('同一次调用的重复工具结果只带第一条', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const ai = addAi(runtime, '沈安');
	const runId = runtime.db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 0)", ai.memberId).lastId;
	const requestId = runtime.db.run(
		"INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'running', 0)",
		runId,
	).lastId;
	runtime.timeline.appendModelOutputs(ai.memberId, requestId, [{ type: 'function_call', call_id: 'c1', name: 'x', arguments: '{}' }]);
	runtime.timeline.appendToolResult(ai.memberId, requestId, { callId: 'c1', name: 'x', output: '第一条', isError: false });
	runtime.timeline.appendToolResult(ai.memberId, requestId, { callId: 'c1', name: 'x', output: '第二条', isError: false });
	const preview = await runtime.runs.contextPreview(ai.memberId);
	const outputs = preview.items.filter(item => (item.value as Record<string, unknown>)['type'] === 'function_call_output');
	assert.equal(outputs.length, 1);
	assert.match(String((outputs[0]!.value as Record<string, unknown>)['output']), /第一条/);
	assert.doesNotMatch(String((outputs[0]!.value as Record<string, unknown>)['output']), /第二条/);
	await runtime.close();
});

test('调用没有工具结果时补一条缺失说明', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const ai = addAi(runtime, '沈安');
	const runId = runtime.db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 0)", ai.memberId).lastId;
	const requestId = runtime.db.run(
		"INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'running', 0)",
		runId,
	).lastId;
	runtime.timeline.appendModelOutputs(ai.memberId, requestId, [{ type: 'function_call', call_id: 'c1', name: 'x', arguments: '{}' }]);
	const preview = await runtime.runs.contextPreview(ai.memberId);
	const outputs = preview.items.filter(item => (item.value as Record<string, unknown>)['type'] === 'function_call_output');
	assert.equal(outputs.length, 1);
	assert.ok(String((outputs[0]!.value as Record<string, unknown>)['output']).endsWith(TOOL_NO_RESULT));
	await runtime.close();
});

test('坏 model_output 不会留下孤立的工具结果', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const ai = addAi(runtime, '沈安');
	const runId = runtime.db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 0)", ai.memberId).lastId;
	const requestId = runtime.db.run(
		"INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'running', 0)",
		runId,
	).lastId;
	const outputId = runtime.timeline.appendModelOutputs(ai.memberId, requestId, [{ type: 42 } as unknown as IModelOutputItem])[0]!;
	runtime.db.run("UPDATE timeline_items SET context_state = 'visible' WHERE item_id = ?", outputId);
	runtime.timeline.appendToolResult(ai.memberId, requestId, { callId: 'c1', name: 'x', output: 'r', isError: false });
	const preview = await runtime.runs.contextPreview(ai.memberId);
	assert.equal(preview.items.filter(item => (item.value as Record<string, unknown>)['type'] === 'function_call_output').length, 0);
	await runtime.close();
});

test('一次 append 多条内容时按顺序分配连续的内容编号', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const host = addAi(runtime, '沈安');
	const runId = runtime.db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 0)", host.memberId).lastId;
	const requestId = runtime.db.run(
		"INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'running', 0)",
		runId,
	).lastId;
	const itemIds = runtime.timeline.appendModelOutputs(host.memberId, requestId, [say('一'), say('二')]);
	assert.deepEqual(itemIds.map(itemId => runtime.timeline.get(host.memberId, itemId)!.contentNumber), [1, 2]);
	await runtime.close();
});

test('上下文预览的合计带校准值：和上下文用量的口径一致；没请求过时等于各项估算的合计', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	// 模型只按不含思考的内容计数（实测 minimax-m4 的行为），思考占的比例不小：比值明显小于 1。
	const counted = (input: readonly object[], tools: readonly object[]) =>
		estimateTokens([...input, ...tools].filter(item => (item as Record<string, unknown>)['type'] !== 'reasoning'));
	const thought = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'r'.repeat(40_000) }] };
	model.script = (_, _index, request) => ({ output: [thought, say('好')], usage: { inputTokens: counted(request.input, request.tools), cachedTokens: 0, outputTokens: 5 } });
	runtime.runs.start();

	// 没请求过：没有锚点、库里也没有记录，全部按估算，两个合计相等。
	const before = await runtime.runs.contextPreview(host.memberId);
	assert.equal(before.calibrationBasis, 'estimate');
	assert.equal(before.calibratedTokens, before.totalTokens);

	for (const text of ['一', '二']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}
	// 请求过之后：按锚点校准，校准值和上下文用量同一个数（同一个 measure）。
	const after = await runtime.runs.contextPreview(host.memberId);
	assert.equal(after.calibrationBasis, 'anchor');
	assert.equal(after.calibratedTokens, runtime.runs.contextUsage(host.memberId).usedTokens);
	assert.ok(after.calibratedTokens < after.totalTokens, `校准后 ${after.calibratedTokens} 应当低于估算合计 ${after.totalTokens}`);

	// 只有旧用量、没有输入证明，不能从位置推测覆盖。
	const fresh = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model });
	const freshHost = addAi(fresh, '沈安', { directMessage: 'all' });
	fresh.db.run(`INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, 'response', 'completed', 1, 2)`, freshHost.memberId);
	const freshRun = fresh.db.get<{ id: number }>('SELECT MAX(run_id) AS id FROM runs')!.id;
	// provider 和 model 写当前这个成员用的（testModels 是 test/fake）：换过模型、报告 0 的记录不能当基数。
	fresh.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, input_tokens, started_at, ended_at) VALUES (?, 'response', 'test', 'fake', 0, 'completed', 5000, 1, 2)`, freshRun);
	fresh.timeline.appendUserInput(freshHost.memberId, { text: '重启后新来的一条' });
	const restarted = await fresh.runs.contextPreview(freshHost.memberId);
	assert.equal(restarted.calibrationBasis, 'estimate');
	assert.equal(restarted.calibratedTokens, restarted.totalTokens);
	assert.equal(restarted.calibratedTokens, fresh.runs.contextUsage(freshHost.memberId).usedTokens);
	await fresh.close();
	// 各项的估算没有变：仍是逐项按原始上下文算的。
	assert.equal(after.totalTokens, after.toolsTokens + after.items.reduce((sum, item) => sum + item.tokens, 0));
	await runtime.close();
});

test('上下文预览：私聊、群聊、外部事件的来源类型', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const group = runtime.groups.create(human.memberId, '讨论', [host.memberId]);
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '私聊');
	runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, '群聊');
	runtime.timeline.appendExternalEvent(host.memberId, { source: '外部', meta: {}, text: '外部事件' }, false);

	const preview = await runtime.runs.contextPreview(host.memberId);
	const kinds = preview.items.map(item => item.kind);
	assert.ok(kinds.includes('direct'), String(kinds));
	assert.ok(kinds.includes('group'), String(kinds));
	assert.ok(kinds.includes('external'), String(kinds));
	await runtime.close();
});

test('上下文预览：压缩后的摘要和省略说明仍能对齐', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	const host = addAi(runtime, '沈安');
	runtime.timeline.appendUserInput(host.memberId, { text: '第一条' });
	runtime.timeline.appendUserInput(host.memberId, { text: '第二条' });
	const [first, second] = runtime.timeline.all(host.memberId);
	const summary = runtime.timeline.appendSummary(host.memberId, {
		text: '摘要', keywords: [], anchorContentNumber: first!.contentNumber,
		startTime: first!.createdAt, endTime: first!.createdAt, rangeText: '',
		counts: { summaries: 0, messages: 1, thinking: 0, outputs: 0, calls: 0, events: 0 },
	});
	runtime.timeline.setContextState(host.memberId, [first!.itemId], 'summarized', summary);
	runtime.timeline.omit(host.memberId, [second!]);

	const preview = await runtime.runs.contextPreview(host.memberId);
	assert.ok(preview.items.some(item => item.kind === 'summary'));
	assert.ok(preview.items.some(item => item.kind === 'omission'));
	await runtime.close();
});

test('上下文预览：图片按模型能不能看图处理，模型配置坏掉仍能返回', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', vision: false }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	const image = runtime.attachments.save('a.png', PNG);
	runtime.timeline.appendUserInput(host.memberId, { text: '看图', attachmentIds: [image.attachmentId] });

	const preview = await runtime.runs.contextPreview(host.memberId);
	const serialized = JSON.stringify(preview.items);
	assert.match(serialized, /Image omitted: the current model does not support images/);
	assert.doesNotMatch(serialized, /base64/);
	assert.equal(model.requests.length, 0);
	// 展示和圆环按实际回放的文字占位计量。
	assert.ok(preview.items.find(item => item.kind === 'user_input')!.tokens < 100);
	assert.equal(preview.totalTokens, runtime.runs.contextUsage(host.memberId).usedTokens);

	const bad = addAi(runtime, '康宁', { model: { provider: 'test', name: 'missing' } });
	const fallback = await runtime.runs.contextPreview(bad.memberId);
	assert.ok(fallback.items.length >= 2);
	assert.equal(fallback.params.model, 'missing');
	assert.equal(typeof fallback.params.prompt_cache_key, 'string');
	assert.ok((fallback.params.prompt_cache_key as string).length > 0);
	await runtime.close();
});

test('普通首发只做一次输入投影，记录和发送复用同一份计量', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const { optimizer } = runtime.runs as unknown as { optimizer: Optimizer };
	const project = t.mock.method(optimizer.estimates, 'project');
	const estimate = t.mock.method(optimizer, 'estimate');
	model.script = () => {
		assert.equal(project.mock.callCount(), 1);
		assert.equal(estimate.mock.callCount(), 0);
		const { measured } = project.mock.calls[0]!.result!;
		const row = runtime.db.get<{ raw: number; predicted: number; budget: number }>(
			'SELECT estimated_input_tokens raw, predicted_input_tokens predicted, input_budget_tokens budget FROM model_requests')!;
		assert.deepEqual([row.raw, row.predicted, row.budget], [measured.raw, measured.tokens, measured.budget]);
		return [];
	};
	runtime.runs.start();
	runtime.timeline.appendUserInput(memberId, { text: '一次计量' });
	await runtime.runs.idle();
	assert.equal(model.requests.length, 1);
	assert.equal(runtime.runs.stopReason(memberId), undefined);
});

test('上下文预览：视觉模型的图片只写成占位，不读图片内容', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', vision: true }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	const image = runtime.attachments.save('a.png', PNG);
	runtime.timeline.appendUserInput(host.memberId, { text: '看图', attachmentIds: [image.attachmentId] });

	const preview = await runtime.runs.contextPreview(host.memberId);
	const serialized = JSON.stringify(preview.items);
	assert.match(serialized, /\[Image \| image\/png/);
	assert.ok(preview.items.find(item => item.kind === 'user_input')!.tokens < 100);
	assert.equal(preview.totalTokens, runtime.runs.contextUsage(host.memberId).usedTokens);
	assert.doesNotMatch(serialized, /base64/);
	assert.equal(model.requests.length, 0);
	await runtime.close();
});

test('关注群聊的操作说明随 manage_group 工具提供', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const plain = addAi(runtime, '沈安');
	const manager = addAi(runtime, '林舟', { tools: ['manage_group'] });
	model.script = () => [say('明白')];
	runtime.runs.start();
	runtime.timeline.appendUserInput(plain.memberId, { text: '你好' });
	runtime.timeline.appendUserInput(manager.memberId, { text: '你好' });
	await runtime.runs.idle();

	const rules = (memberId: string) => JSON.stringify(model.requests.find(request => request.memberId === memberId)!.input[0]);
	assert.doesNotMatch(rules(plain.memberId), /manage_group/);
	assert.doesNotMatch(rules(manager.memberId), /manage_group/);
	assert.match(runtime.tools.get('manage_group')!.description, /follow a group chat/);
	// 只选了 manage_group 的成员仍可查找已压缩的历史。
	assert.ok(rules(manager.memberId).includes('# Summaries and omitted content\\n- Earlier content may have been compacted into summaries'));
	await runtime.close();
});

test('运行合计各次请求的 token；有请求报告缓存时合计缓存，都没报告时是 null', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index) => index === 0
		? { output: [sendCall('c1', human, '好')], usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 30 } }
		: { output: [], usage: { inputTokens: 1100, cachedTokens: 1000, outputTokens: 5 } };
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '回个好' });
	await runtime.runs.idle();
	model.script = () => [];
	runtime.timeline.appendUserInput(host.memberId, { text: '没事了' });
	await runtime.runs.idle();

	assert.deepEqual(runtime.runs.list(host.memberId).map(run => [run.requestCount, run.inputTokens, run.cachedTokens, run.outputTokens]), [
		[1, 0, null, 0],
		[2, 2100, 1000, 35],
	]);
	// 按结束时间取：只返回在这之后（含）结束的，按运行编号倒序，合计不变。
	const [newest, older] = runtime.runs.list(host.memberId);
	assert.deepEqual(runtime.runs.list(host.memberId, 50, older!.endedAt!).map(run => [run.requestCount, run.inputTokens, run.cachedTokens, run.outputTokens]), [
		[1, 0, null, 0],
		[2, 2100, 1000, 35],
	]);
	assert.deepEqual(runtime.runs.list(host.memberId, 50, newest!.endedAt! + 1), []);
	await runtime.close();
});

test('运行中每次回复请求完成后推送这次运行的统计；进行中的运行不在按结束时间取的列表里', async t => {
	let index = 0;
	let human: { memberId: string; name: string };
	let requested = () => {};
	let release = () => {};
	const reached = new Promise<void>(resolve => { requested = resolve; });
	const released = new Promise<void>(resolve => { release = resolve; });
	// 第一次请求调用工具，完成后推一次统计；第二次请求停在生成中，等断言完再放行。
	const client: IModelClient = {
		async respond(_request: IModelRequest, _signal: AbortSignal, _onDelta: unknown, onOutput: OutputListener): Promise<IModelResponse> {
			await Promise.resolve();
			if (index++ === 0) return { output: [sendCall('c1', human, '好')], outputDurationMs: 1200, usage: { inputTokens: 1000, cachedTokens: 400, outputTokens: 30, reasoningTokens: 20 } };
			onOutput({ type: 'text' });
			requested();
			await released;
			return { output: [say('好')], outputDurationMs: 100, usage: { inputTokens: 1100, cachedTokens: 1000, outputTokens: 5 } };
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: client });
	human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	/** 统计没变就不记：换步骤、开始输出另一项也带着同一份统计。 */
	const stats: (string | null)[] = [];
	let latest: IMemberActivity | undefined;
	let last: string | null | undefined;
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || event.memberId !== host.memberId) return;
		const activity = event.activity;
		const value = activity ? `${activity.run.requestCount}/${activity.run.inputTokens}/${activity.run.cachedTokens}/${activity.run.outputTokens}` : null;
		if (value !== last) stats.push(value);
		last = value;
		if (activity) latest = activity;
	});
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '回个好' });
	await reached;

	// 进行中：按结束时间取不到；不带这个条件时在列表里，状态是 running。
	const [running] = runtime.runs.list(host.memberId);
	assert.deepEqual(runtime.runs.list(host.memberId, 50, 0), []);
	// 列表和活动都数已经发起的两次请求，只有已经结束的请求贡献统计用量。
	assert.deepEqual([running!.status, running!.requestCount, running!.inputTokens], ['running', 2, 1000]);
	// 活动里的统计和列表里这次运行的合计算法一样，开始时间也一样。
	assert.deepEqual(latest!.run, {
		runId: running!.runId, kind: 'response', startedAt: running!.startedAt, requestCount: 2, inputTokens: 1000, cachedTokens: 400, outputTokens: 30,
		outputSpeed: { outputTokens: 30, durationMs: 1200, requests: 1 },
		endedRequests: 1, successfulRequests: 1, inputReports: 1, cachedReports: 1, outputReports: 1, automaticRetries: 0, responseRetries: 0, hasResponseDiagnostics: false, hasResponseDetails: false,
	});
	assert.deepEqual(running!.outputSpeed, latest!.run.outputSpeed);
	// 运行开始、两次请求各自开始及结束、运行结束。
	assert.deepEqual(stats, ['0/0/null/0', '1/0/null/0', '1/1000/400/30', '2/1000/400/30']);

	release();
	await runtime.runs.idle();
	assert.deepEqual(stats, ['0/0/null/0', '1/0/null/0', '1/1000/400/30', '2/1000/400/30', '2/2100/1400/35', null]);
	const overall = { outputTokens: 35, durationMs: 1300, requests: 2 };
	assert.deepEqual(latest!.run.outputSpeed, overall);
	assert.deepEqual(runtime.runs.list(host.memberId)[0]?.outputSpeed, overall);
	await runtime.close();
});

test('用量接口：按模型合计上游返回的 token，可以只看一个成员、一段时间，失败的请求单独计数', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const other = addAi(runtime, '陈屿', { directMessage: 'all' });
	model.script = (_, index) => index === 0
		? { output: [sendCall('c1', human, '好')], usage: { inputTokens: 1000, cachedTokens: 200, outputTokens: 30 } }
		: { output: [], usage: { inputTokens: 1100, cachedTokens: 1000, outputTokens: 5 } };
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '回个好' });
	runtime.timeline.appendUserInput(other.memberId, { text: '也说一句' });
	await runtime.runs.idle();

	// 两个成员各两次请求，合计四次的 token。
	const all = runtime.runs.usage();
	assert.deepEqual([all.requests, all.inputTokens, all.cachedTokens, all.outputTokens, all.failedRequests], [4, 4200, 2400, 70, 0]);
	assert.deepEqual(all.groups.map(item => [item.key, item.provider, item.model, item.requests, item.inputTokens]), [['test/fake', 'test', 'fake', 4, 4200]]);
	assert.equal(all.since, null);
	assert.equal(all.until, null);

	// 按成员分组：两个成员各两次请求，数字完全一样（成员 ID 是随机的，两边都排一下再比）。
	const byMember = runtime.runs.usage({ groupBy: 'member' });
	assert.deepEqual(byMember.groups.map(item => [item.memberId, item.requests, item.inputTokens, item.outputTokens]).sort(), [
		[host.memberId, 2, 2100, 35],
		[other.memberId, 2, 2100, 35],
	].sort());
	assert.equal(byMember.groups.every(item => item.provider === undefined && item.memberId !== undefined), true);

	// 只看一个成员。
	const one = runtime.runs.usage({ memberId: host.memberId });
	assert.deepEqual([one.requests, one.inputTokens, one.outputTokens], [2, 2100, 35]);

	// 时间窗：含头不含尾。请求的时间都是真实时间，取运行开始前一分钟、前一分半两个边界。
	const startedAt = runtime.runs.list(host.memberId)[0]!.startedAt;
	assert.equal(runtime.runs.usage({ since: startedAt - 60_000 }).requests, 4);
	assert.equal(runtime.runs.usage({ until: startedAt - 60_000 }).requests, 0);
	assert.equal(runtime.runs.usage({ since: startedAt - 60_000, until: startedAt - 30_000 }).requests, 0);

	// 请求失败的那次不算进合计，单独计数。
	model.script = () => { throw new ModelError('internal', '模型服务出错', false); };
	runtime.timeline.appendUserInput(host.memberId, { text: '再来' });
	await runtime.runs.idle();
	const afterFailure = runtime.runs.usage({ memberId: host.memberId });
	assert.deepEqual([afterFailure.requests, afterFailure.inputTokens, afterFailure.failedRequests], [2, 2100, 1]);
	// 失败数也按时间窗筛：把窗口放到失败请求之前，就数不到它。
	assert.equal(runtime.runs.usage({ memberId: host.memberId, until: startedAt - 60_000 }).failedRequests, 0);
	await runtime.close();
});

test('用量：还在跑的请求不算失败，成功后进合计', async t => {
	// 模型一直不返回：第一次请求停在运行中。
	let release: (() => void) | undefined;
	const hanging: IModelClient = {
		respond: async () => await new Promise<IModelResponse>(resolve => {
			release = () => resolve({ output: [], usage: { inputTokens: 500, cachedTokens: 100, outputTokens: 20 } });
		}),
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: hanging });
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '算一下' });
	// 等到这一次请求真的发出去了（运行中的请求已经记下来了）。
	while (!release) await new Promise(resolve => setTimeout(resolve, 5));

	const running = runtime.runs.usage();
	assert.deepEqual([running.requests, running.inputTokens, running.failedRequests], [0, 0, 0]);

	release();
	await runtime.runs.idle();
	const done = runtime.runs.usage();
	assert.deepEqual([done.requests, done.inputTokens, done.outputTokens, done.failedRequests], [1, 500, 20, 0]);
	await runtime.close();
});

test('运行中推送正在做什么：请求模型、执行工具（参数截短）、执行完去掉，运行结束推送 null', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const steps: string[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || event.memberId !== host.memberId) return;
		const { activity } = event;
		steps.push(activity ? `${activity.phase}:${activity.calls.map(call => `${call.name}/${(call.args as { text: string }).text.length}`).join(',')}` : 'null');
		if (activity) assert.equal(runtime.runs.activity(host.memberId), activity);
	});
	model.script = (_, index) => index === 0 ? [sendCall('c1', human, '长'.repeat(500))] : [];
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '说点长的' });
	await runtime.runs.idle();

	// 每次请求完成后多推一条（统计变了）：第一次请求完成在换到执行工具之前，第二次完成在运行结束之前。
	assert.deepEqual(steps, ['model:', 'model:', 'model:', 'model:', 'tools:send_message/202', 'tools:', 'model:', 'model:', 'model:', 'null']);
	assert.equal(runtime.runs.activity(host.memberId), undefined);
	await runtime.close();
});

test('请求模型时推送模型正在输出哪一项：开始输出另一项不算换了一步，同样的不重复推送；重试时回到 null', async t => {
	let attempts = 0;
	let human: { memberId: string; name: string };
	const client: IModelClient = {
		async respond(_request, _signal, onDelta, onOutput) {
			await Promise.resolve();
			attempts++;
			onDelta('text', '  ');
			onOutput({ type: 'reasoning' });
			onDelta('reasoning', '思考');
			// 第一次请求输出到一半断了，重试一次。
			if (attempts === 1) throw new ModelError('stream_error', '模型服务报错：断了', { source: 'event.error' });
			if (attempts > 2) return { output: [], usage: undefined };
			// 也兼容只推增量的客户端。同一项的大量增量不应重复推送活动。
			for (let i = 0; i < 500; i++) onDelta('text', '字');
			onOutput({ type: 'call', name: 'send_message' });
			onOutput({ type: 'call', name: 'send_message' });
			return { output: [say('好'), sendCall('c1', human, '一'), sendCall('c2', human, '二')], usage: undefined };
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: client });
	human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const steps: string[] = [];
	const since: number[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || event.memberId !== host.memberId) return;
		const { activity } = event;
		const output = activity?.output;
		steps.push(activity ? `${activity.phase}:${output ? output.type === 'call' ? `call/${output.name}` : output.type : ''}` : 'null');
		if (activity?.phase === 'model') {
			since.push(activity.since);
			assert.equal(!!activity.request?.streaming, !!output);
		}
	});
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '发两条' });
	await runtime.runs.idle();

	// 每次请求完成后多推一条（统计变了）：output 和 since 都和上一条一样。
	assert.deepEqual(steps, ['model:', 'model:', 'model:', 'model:reasoning', 'model:', 'model:', 'model:reasoning', 'model:text', 'model:call/send_message', 'model:call/send_message', 'tools:', 'tools:', 'tools:', 'model:', 'model:', 'model:reasoning', 'model:reasoning', 'null']);
	// 第一次请求里开始输出的每一项（请求完成后推的那条也算），这一步开始的时间都和这次请求开始时一样。
	assert.equal(new Set(since.slice(1, 10)).size, 1);
	await runtime.close();
});

test('中止的运行记下原因：暂停时是「已暂停」，删除成员时是「成员被删除」', async t => {
	let requested = () => {};
	// 请求一直等到被中止。
	const model: IModelClient = {
		respond: (_request, signal) => new Promise((_resolve, reject) => {
			requested();
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		}),
	};
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const host = addAi(runtime, '沈安');
	const stopWhileRequesting = async (stop: () => unknown) => {
		const reached = new Promise<void>(resolve => { requested = resolve; });
		runtime.timeline.appendUserInput(host.memberId, { text: '在吗' });
		await reached;
		stop();
		await runtime.runs.idle();
		const [run] = runtime.runs.list(host.memberId);
		return `${run!.status}:${run!.error}`;
	};
	runtime.runs.start();

	assert.equal(await stopWhileRequesting(() => runtime.runs.pause(host.memberId)), 'stopped:已暂停');
	runtime.runs.resume(host.memberId);
	assert.equal(await stopWhileRequesting(() => runtime.memberFolders.remove(host.memberId)), 'stopped:成员被删除');
	await runtime.close();
});

const ORDER = '订周五下午两点到四点的会议室，十个人，要有投影仪和白板，订好后发我确认';
// 旧消息约 2.1 万 token，加上固定开销后，模拟上游报告的 7 万到 7.5 万输入处于可校准范围。
const LONG_ORDER = ORDER + '会议资料'.repeat(7_000);
const ORDER_REPLY = '好的，我这就去订周五下午两点到四点的会议室，十个人，带投影仪和白板';
/** 摘要和说明里的时间范围：两端到分钟，后面跟一次时区和 UTC 偏移（测试里不跨夏令时，只有一个偏移）。 */
const RANGE_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} to \d{4}-\d{2}-\d{2} \d{2}:\d{2} \([^,()]+, UTC[+-]\d{2}:\d{2}\)$/;

function proposal(ops: readonly object[], memory: readonly object[] = []): IModelOutputItem[] {
	return [say(JSON.stringify({ ops, memory }))];
}

/** 第二次压缩请求里运行时指令的开头和结尾（见 compactionPrompt.ts）。 */
const RETRY_HEAD = compactionPrompt.retryHead;
const RETRY_TAIL = compactionPrompt.retryTail;

/** 上下文里每条内容的第一行：编号消息（去掉编号后面带的时间）、工具调用、思考、工具结果和自己的输出；收到的内容和摘要的正文各跟在编号后面，这里不列。 */
function heads(input: readonly object[]): string[] {
	return timelineOf(input).flatMap(raw => {
		const item = raw as Record<string, any>;
		if (item['type'] === 'function_call') return [`调用:${item['name']}`];
		if (item['type'] === 'reasoning') return ['思考'];
		if (item['type'] === 'function_call_output') return [String(typeof item['output'] === 'string' ? item['output'] : item['output'][0].text).split('\n')[0]!];
		const text = typeof item['content'] === 'string' ? item['content'] : String(item['content'][0].text);
		if (item['role'] === 'user') return /^\[content \d+\]/.test(text) ? [text.replace(/ Time: .*$/, '')] : [];
		return [`输出:${text}`];
	});
}

/** 压缩请求的任务说明。 */
function taskOf(request: IModelRequest): string {
	const task = compactionTaskOf(request);
	assert.ok(task);
	return task;
}

/** 压缩请求里可以处理的编号：任务说明写了「内容编号 N and after it」不能处理时，只到它前面。 */
function processable(request: IModelRequest): number[] {
	const boundary = /- Content numbered (\d+) and after it/.exec(taskOf(request))?.[1];
	const numbers: number[] = [];
	for (const head of heads(request.input)) {
		const number = /^\[content (\d+)\]$/.exec(head)?.[1];
		if (!number) continue;
		if (number === boundary) break;
		numbers.push(Number(number));
	}
	return numbers;
}

test('输入到了七成时压缩：运行结束时马上压缩；编号写在正常的上下文里，压缩请求只在最后加任务说明；摘要放在原来的位置；最近看过的一组不能处理', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const fromHuman = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	model.script = (_, index, request) => {
		if (isCompaction(request)) return proposal([{ op: 'summarize', ids: ['1'], summary: '张三让我订周五会议室，我答应了' }]);
		// 第二次回复报告的输入到了七成：运行结束时马上压缩。
		return { output: index === 0 ? [say(ORDER_REPLY)] : index === 1 ? [say('已订好')] : [], usage: { inputTokens: index === 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	await fromHuman(LONG_ORDER);
	await fromHuman('订好了吗');

	const [, second, optimization] = model.requests;
	assert.equal(optimization!.toolChoice, undefined);
	// 前面和正常请求一样（末尾的运行环境和通讯录每次重新生成），能命中缓存；没调用工具的回复没有编号，跟着前面的编号。
	assert.deepEqual(optimization!.input.slice(0, second!.input.length - 2), second!.input.slice(0, -2));
	// 任务说明是运行时的指令（developer 角色），排在输入的最后一项；时间线部分和正常请求逐项相同。
	assert.deepEqual(heads(optimization!.input), ['[content 1]', `输出:${ORDER_REPLY}`, '[content 3]', '输出:已订好']);
	assert.equal((optimization!.input.at(-1) as any).role, 'developer');
	assert.ok(taskOf(optimization!).startsWith('[Context compaction task] Output only a compaction plan.'));
	// 没有没看过的内容，最近看过的一组（订好了吗和回答）不能处理。
	assert.ok(taskOf(optimization!).includes('- Content numbered 3 and after it is recent content and must not be handled this time.'));
	assert.doesNotMatch(taskOf(optimization!), /only part of it is provided/);

	await fromHuman('再订下周一的');
	const last = model.requests.at(-1)!;
	// 摘要用它代替的最早那条内容的编号，不用自己的条目 ID（6，前面是压缩记录）：排在最前面，编号也最小。
	assert.deepEqual(heads(last.input), ['[content 1]', '[content 3]', '输出:已订好', '[content 7]']);
	assert.deepEqual(describe(last.input), ['收到:张三让我订周五会议室，我答应了', '收到:订好了吗', '输出:已订好', '收到:再订下周一的']);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`), [
		'response/completed/1', 'optimization/completed/1', 'response/completed/1', 'response/completed/1',
	]);
	// 最后一次回复什么都没返回：代它记一条空文字，不进上下文。
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => `${item.kind}/${item.contextState}`), [
		'message/summarized', 'model_output/summarized', 'message/visible', 'model_output/visible', 'optimization/visible', 'summary/visible', 'message/visible', 'model_output/unreturned',
	]);
	await runtime.close();
});

test('几份摘要各自代替不连续的内容：编号用各自代替的最早那条，按先后递增、不重复', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const fromHuman = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	model.script = (_, index, request) => {
		if (isCompaction(request)) return proposal([{ op: 'summarize', ids: [1, 5], summary: '一和三' }, { op: 'summarize', ids: [3], summary: '二' }]);
		// 第四次回复报告的输入到了七成：运行结束时马上压缩，最近看过的一组（四）不能处理。
		return { output: index < 4 ? [say(`回复${index}`)] : [], usage: { inputTokens: index === 3 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	await fromHuman('一'.repeat(10_000));
	await fromHuman('二'.repeat(10_000));
	await fromHuman('三'.repeat(10_000));
	await fromHuman('四');
	await fromHuman('五');

	assert.deepEqual(heads(model.requests.at(-1)!.input), ['[content 1]', '[content 3]', '[content 7]', '输出:回复3', '[content 12]']);
	assert.deepEqual(describe(model.requests.at(-1)!.input), ['收到:一和三', '收到:二', '收到:四', '输出:回复3', '收到:五']);
	await runtime.close();
});

test('请求前压缩时最近的内容不能处理：没看过的结果和最近看过的一组；方案不合规时带着输出和原因再请求一次，第二次合规的执行、不合规的跳过；两次的经过记进压缩记录，不进上下文', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const fromHuman = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	/** 活动里这次运行请求了多少次（变了才记）。 */
	const stats: string[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || event.memberId !== host.memberId || !event.activity) return;
		const value = `${event.activity.run.runId}/${event.activity.run.requestCount}`;
		if (value !== stats.at(-1)) stats.push(value);
	});
	const answer = [think('rs_1'), ...proposal([{ op: 'summarize', ids: [1], summary: '张三让我订周五会议室，我答应了' }, { op: 'prune', ids: [3] }])];
	model.script = (_, index, request) => {
		if (isCompaction(request)) return answer;
		// 第二次回复调用了工具，报告的输入到了七成：下一次请求前先压缩。
		if (index === 1) return { output: [sendCall('c1', human, '订好了')], usage: { inputTokens: 75_000, cachedTokens: 0, outputTokens: 10 } };
		return { output: index === 0 ? [say(ORDER_REPLY)] : [], usage: { inputTokens: 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	await fromHuman(LONG_ORDER);
	await fromHuman('订好了吗');

	const [first, second] = model.requests.filter(isCompaction);
	assert.ok(taskOf(first!).includes('- Content numbered 3 and after it is recent content and must not be handled this time.'));
	assert.deepEqual(second!.input, [
		...first!.input,
		// 思考和文字一起带回，和平时带回模型的输出一样：思考去掉 id。
		{ type: 'reasoning', summary: [], encrypted_content: '加密的rs_1' },
		...answer.slice(1),
		{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: `The last attempt did not meet the requirements, and none of it was carried out:\n- Ineligible content numbers in summarize or prune operations (1): 3\n\n${RETRY_TAIL}` }] },
	]);
	assert.equal(model.requests.filter(isCompaction).length, 2);
	// 编号和先后一致：摘要用代替的最早那条的编号；调用了工具的回复用这次回复第一项输出（调用，4）的编号，不用结果的（5）。
	assert.deepEqual(heads(model.requests.at(-1)!.input), ['[content 1]', '[content 3]', '[content 4]', '调用:send_message', 'Sent']);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`), ['response/completed/4', 'response/completed/1']);
	// 第二次运行：回复（1）、不合规的压缩请求（2）、重新请求的压缩请求（3）、回复（4）——每完成一次请求推一次，不等整轮结束。
	const [secondRun] = runtime.runs.list(host.memberId);
	assert.deepEqual(stats, ['1/0', '1/1', `${secondRun!.runId}/0`, `${secondRun!.runId}/1`, `${secondRun!.runId}/2`, `${secondRun!.runId}/3`, `${secondRun!.runId}/4`]);
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => `${item.kind}/${item.contextState}`), [
		'message/summarized', 'model_output/summarized', 'message/visible', 'model_output/visible', 'tool_result/visible', 'optimization/visible', 'summary/visible', 'model_output/unreturned',
	]);
	// 压缩记录：两次请求的输出和不合规的地方（第一次整份没执行，第二次跳过了这一处），排在结果前面；思考只有加密内容，没有文字。
	const record = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	const { requests, estimate, estimateVersion, contextUsage, ...rest } = record.optimization;
	assert.equal(estimateVersion, ESTIMATE_VERSION);
	assert.ok(contextUsage && contextUsage.before.estimatedTokens >= 75_000 && contextUsage.after?.basis === 'scaled');
	assert.deepEqual({ ...rest, startedAt: 0, endedAt: 0 }, {
		runId: 2, trigger: 'before_request', status: 'completed', error: null, startedAt: 0, endedAt: 0, schedule: {},
		compactionModel: { source: 'conversation', provider: 'test', model: 'fake', reasoning: null },
		appliedRequestId: 4, reuse: { responseRequestId: 2, requestId: 4, units: 0 },
	});
	assert.deepEqual(requests.map(({ target, predictedInputTokens, inputBudgetTokens, ...request }) => {
		assert.deepEqual(target, { model: 'fake', provider: 'test', window: 100_000 });
		assert.ok(predictedInputTokens && inputBudgetTokens && inputBudgetTokens >= predictedInputTokens);
		return { ...request, requestId: 0 };
	}), [1, 2].map(attempt => ({
		...(attempt === 1 ? { retryMode: 'full' } : {}),
		requestId: 0, status: 'completed', reasoning: '', output: JSON.stringify({ ops: [{ op: 'summarize', ids: [1], summary: '张三让我订周五会议室，我答应了' }, { op: 'prune', ids: [3] }], memory: [] }),
		problems: ['Ineligible content numbers in summarize or prune operations (1): 3'], retries: [], automaticRetries: 0, formatFallbackRequestIds: [], inputTokens: null, cachedTokens: null, outputTokens: null,
	})));
	assert.ok(estimate.after !== null && estimate.after < estimate.before);
	await runtime.close();
});

test('调用了工具的回复：编号消息排在这次请求的思考之前，调用和结果相邻', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const call = sendCall('c1', human, '订好了');
	model.script = (_, index) => index === 0 ? { output: [think('rs_1'), call], usage: { outputTokens: 250 } } : [];
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '订会议室');
	await runtime.runs.idle();

	// 编号 → 思考 → 调用 → 结果：编号不能在思考和调用之间，调用和结果之间不能插进别的东西。
	const next = model.requests.at(-1)!;
	assert.deepEqual(heads(next.input), ['[content 1]', '[content 2]', '思考', '调用:send_message', 'Sent']);
	const preview = await runtime.runs.contextPreview(host.memberId);
	const remainder = 250 - estimateTokens([call]);
	assert.deepEqual(preview.items.filter(item => item.kind === 'thinking').map(item => item.tokens), [remainder]);
	const raw = estimateTokens([...next.tools, ...next.input.filter(item => !('encrypted_content' in item))]) + remainder;
	assert.equal(preview.totalTokens, raw);
	assert.equal(runtime.runs.contextUsage(host.memberId).usedTokens, raw);
	assert.equal(runtime.db.get<{ n: number }>('SELECT estimated_input_tokens n FROM model_requests ORDER BY request_id DESC LIMIT 1')!.n, raw);
	await runtime.close();
});

test('压缩的输出只有思考、没有文字时，第二次请求不带回输出，只说明哪里不合规', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	model.script = (_, index, request) => {
		if (isCompaction(request)) return model.requests.filter(isCompaction).length === 1 ? [think('rs_1'), say('')] : proposal([{ op: 'prune', ids: [1] }]);
		// 第二次回复报告的输入到了七成：运行结束时马上压缩，最近看过的一组不能处理。
		return { output: [say(ORDER_REPLY)], usage: { inputTokens: index === 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	for (const text of [LONG_ORDER, '订好了吗']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}

	const [first, second] = model.requests.filter(isCompaction);
	assert.deepEqual(second!.input, [
		...first!.input,
		{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: `The previous output is omitted. Regenerate the plan from the original context and the issues below.\nThe last attempt did not meet the requirements, and none of it was carried out:\n- The output is not the required JSON format\n\n${RETRY_TAIL}` }] },
	]);
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => `${item.kind}/${item.contextState}`), [
		'message/pruned', 'model_output/pruned', 'message/visible', 'model_output/visible', 'optimization/visible', 'pruning/visible',
	]);
	await runtime.close();
});

test('整理收到空列表后重问，拒绝段即使是合法的方案 JSON 也不能落地', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const refusal = JSON.stringify({ ops: [{ op: 'prune', ids: [1] }], memory: [{ op: 'memory_add', text: '不应写入' }] });
	let attempts = 0;
	model.script = (_, index, request) => {
		if (isCompaction(request)) return ++attempts === 1 ? [] : [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal }] }];
		return { output: [say(ORDER_REPLY)], usage: { inputTokens: index === 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	for (const text of [LONG_ORDER, '订好了吗']) {
		runtime.timeline.appendUserInput(memberId, { text });
		await runtime.runs.idle();
	}
	assert.equal(attempts, 2);
	const items = runtime.timeline.all(memberId);
	const record = items.find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	assert.equal(record.optimization.status, 'failed');
	assert.deepEqual(record.optimization.requests.map(request => request.problems), [[compactionPrompt.problems.invalidJson], [compactionPrompt.problems.refusal]]);
	assert.equal(record.optimization.requests[1]?.output, refusal);
	assert.equal(items[0]?.contextState, 'visible');
	assert.equal(runtime.memories.read(memberId), '');
});

test('压缩时记忆替换失败或超过容量则整组跳过，不重问，保留原记忆快照和摘要时间范围', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	runtime.memories.write(host.memberId, '张三是产品经理', true);
	const fromHuman = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	const memorySection = (request: IModelRequest) => memoryOf(request.input);

	model.script = (_, index, request) => {
		if (isCompaction(request)) {
			return proposal([{ op: 'summarize', ids: [1], summary: '张三让我订周五会议室' }], [
				{ op: 'memory_add', text: '张三开会习惯订周五' },
				{ op: 'memory_replace', old_text: '张三是设计师', new_text: '张三是产品总监' },
				{ op: 'memory_add', text: '长'.repeat(6000) },
				{ op: 'memory_replace', old_text: '产品经理', new_text: '产品总监' },
			]);
		}
		// 第二次回复报告的输入到了七成：运行结束时马上压缩，最近看过的一组不能处理。
		return { output: index === 0 ? [say(ORDER_REPLY)] : [], usage: { inputTokens: index === 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	await fromHuman(LONG_ORDER);
	await fromHuman('订好了吗');
	await fromHuman('还有别的吗');

	const [optimization, retry] = model.requests.filter(isCompaction);
	assert.equal(memorySection(optimization!), '张三是产品经理');
	assert.ok(taskOf(optimization!).includes('The current memory is the same as the "# Your memory" section at the start, 7 characters.'));
	assert.equal(retry, undefined);
	const record = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization')!.optimization;
	assert.equal(record.status, 'completed');
	assert.equal(record.requests[0]!.memorySkipped, true);
	assert.deepEqual(record.requests[0]!.problems, [
		'Memory edit 2: old_text was not found in the memory; check it against the latest full memory, correct it and try again.',
		'Memory edit 3: memory would hold 6018 characters after the change, over the limit of 6000',
	]);
	assert.equal(runtime.memories.read(host.memberId), '张三是产品经理');
	assert.ok(!runtime.timeline.all(host.memberId).some(item => item.kind === 'memory_change'));
	const last = model.requests.at(-1)!;
	assert.equal(memorySection(last), '张三是产品经理');
	const items = last.input.map(raw => raw as Record<string, any>);
	const index = items.findIndex(item => item['role'] === 'user' && String(item['content'][0].text).includes('张三让我订周五会议室'));
	// 时间范围是压缩时写下的那段文字，原样放进上下文。
	const stored = runtime.timeline.all(host.memberId).find(item => item.kind === 'summary');
	assert.ok(stored?.kind === 'summary');
	assert.match(stored.summary.rangeText, RANGE_TEXT);
	// 摘要前面一条是只写着编号的消息，正文里没有编号。
	assert.match(items[index - 1]!['content'][0].text, /^\[content \d+\]$/);
	assert.equal(items[index]!['content'][0].text, `Summary | Covers ${stored.summary.rangeText}\n张三让我订周五会议室`);
	assert.deepEqual(describe(last.input).slice(-1), ['收到:还有别的吗']);
	await runtime.close();
});

test('压缩时记下统计：每条摘要记下代替了什么；删掉的合成一条删除记录，排在摘要后面，不进上下文；再整理旧摘要时算一条摘要，原文改为指向新摘要', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const long = (label: string) => `${label}${'讨论'.repeat(14_000)}`;
	const replies = [[think('rs_1'), say(ORDER_REPLY)], [say(''), sendCall('c1', human, '收到')], [], [say('还在订')], [say('订好了')]];
	let responses = 0;
	let optimizations = 0;
	model.script = (_, _index, request) => {
		if (isCompaction(request)) {
			const numbers = processable(request);
			return proposal(++optimizations === 1
				? [
					// 关键词去掉重复的、过长的和被代替的内容里没有的。
					{ op: 'summarize', ids: [numbers[0]], summary: '张三让我订会议室，我答应了', keywords: ['订会议室', '没有这个词', '订会议室', 'x'.repeat(65)] },
					{ op: 'prune', ids: [numbers[1]] },
					{ op: 'prune', ids: [numbers[2]] },
				]
				// 「订会议室」是旧摘要核对过的关键词；「投影仪」只在旧摘要代替的原文里；「收到」在删掉的内容里，这条摘要没有代替它。
				: [{ op: 'summarize', ids: numbers, summary: '张三让我订会议室，问过进度', keywords: ['订会议室', '收到', '进度', '投影仪'] }],
				optimizations === 1 ? [{ op: 'memory_add', text: '张三常订会议室' }] : []);
		}
		// 第四次、第五次回复报告的输入到了七成：运行结束时马上压缩，最近看过的一组不能处理。
		return { output: replies[responses]!, usage: { inputTokens: responses++ >= 3 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	for (const text of [long('订会议室'), long('先回我一句'), long('进度怎么样')]) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}
	const beforeSecond = model.requests.length;
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '订好了吗');
	await runtime.runs.idle();

	const items = runtime.timeline.all(host.memberId);
	assert.deepEqual(items.map(item => `${item.kind}/${item.contextState}`), [
		'message/summarized', 'model_output/summarized', 'model_output/summarized',
		// 发完消息那一轮什么都没返回：代它记的空文字记成没带回，不在上下文里，压缩不处理。
		'message/pruned', 'model_output/pruned', 'model_output/pruned', 'tool_result/pruned', 'model_output/unreturned',
		'message/summarized', 'model_output/summarized',
		'optimization/visible', 'memory_change/visible', 'summary/summarized', 'pruning/visible',
		'message/visible', 'model_output/visible', 'optimization/visible', 'summary/visible',
	]);
	const zero = { summaries: 0, messages: 0, thinking: 0, outputs: 0, calls: 0, events: 0 };
	const [first, second] = items.filter(item => item.kind === 'summary');
	// 发出的消息算消息；和工具调用一起保存下来的没有文字的直接输出不算。
	assert.deepEqual(first?.kind === 'summary' && first.summary.counts, { ...zero, messages: 1, thinking: 1, outputs: 1 });
	const pruning = items.find(item => item.kind === 'pruning');
	assert.deepEqual(pruning?.kind === 'pruning' && pruning.pruning, { counts: { ...zero, messages: 2 } });
	assert.deepEqual(second?.kind === 'summary' && second.summary.counts, { ...zero, summaries: 1, messages: 1, outputs: 1 });
	assert.deepEqual([first?.kind === 'summary' && first.summary.keywords, second?.kind === 'summary' && second.summary.keywords], [['订会议室'], ['订会议室', '进度', '投影仪']]);
	// 旧摘要和它代替的原文都直接指向新摘要。
	assert.deepEqual(items.filter(item => item.contextState === 'summarized').map(item => item.summaryItemId), Array(6).fill(second!.itemId));
	// 删除记录和记忆的修改一样不进上下文：第二次压缩前的请求里只有摘要、最近的一问一答和新消息。摘要后面写关键词。
	assert.equal(describe(model.requests[beforeSecond]!.input).length, 4);
	assert.ok(JSON.stringify(model.requests[beforeSecond]!.input).includes('张三让我订会议室，我答应了\\n\\nKeywords: 订会议室'));
	await runtime.close();
});

test('旧摘要被删掉时，它代替的原文也改为已删除，不再指向摘要', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	let responses = 0;
	let optimizations = 0;
	model.script = (_, _index, request) => {
		if (isCompaction(request)) {
			const numbers = processable(request);
			return proposal(++optimizations === 1 ? [{ op: 'summarize', ids: [numbers[0]], summary: '张三让我订会议室', keywords: [] }] : [{ op: 'prune', ids: [numbers[0]] }]);
		}
		// 第二次、第三次回复报告的输入到了七成：运行结束时马上压缩。
		return { output: [say('好')], usage: { inputTokens: responses++ >= 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	for (const text of ['订会议室', '第二件事', '第三件事']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `${text}${'讨论'.repeat(14_000)}`);
		await runtime.runs.idle();
	}
	const items = runtime.timeline.all(host.memberId);
	assert.deepEqual(items.slice(0, 2).map(item => [item.contextState, item.summaryItemId]), [['pruned', null], ['pruned', null]]);
	assert.deepEqual(items.filter(item => item.kind === 'summary').map(item => item.contextState), ['pruned']);
	await runtime.close();
});

test('压缩请求放不下全部内容时按先后从最早的带：能处理的带完，接着带最近的内容，带到放不下为止', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const group = runtime.groups.create(human.memberId, '讨论', [host.memberId]);
	const long = (label: string) => `${label} ${'讨论'.repeat(1000)}`;
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request) }]) : [];
	runtime.runs.start();
	// 先看过 30 条长消息，分两批，免得一次没看过的太多。
	for (const batch of [0, 1]) {
		runtime.runs.pause(host.memberId);
		for (let index = 0; index < 15; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, long(`看过${batch * 15 + index}`));
		runtime.runs.resume(host.memberId);
		await runtime.runs.idle();
	}
	// 再攒 25 条不唤醒的群聊消息，最后一条私聊唤醒它。
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 25; index++) runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, long(`新${index}`));
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '看看群里说了什么');
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	const [optimization] = model.requests.filter(isCompaction);
	const received = describe(optimization!.input).map(text => text.split(' ')[0]);
	const boundary = /- Content numbered (\d+) and after it/.exec(taskOf(optimization!))?.[1];
	assert.ok(boundary);
	// 看过的全带上，最近看过的几条（约 5%）不能处理；接着按先后带没看过的，最新的几条没带上。
	assert.ok(received.includes('收到:看过0') && received.includes('收到:看过29') && received.includes('收到:新0'));
	assert.ok(!received.includes('收到:新24') && !received.includes('收到:看看群里说了什么'));
	assert.match(taskOf(optimization!), /only part of it is provided/);
	const numbers = processable(optimization!);
	assert.ok(numbers.length > 20 && numbers.length < 30, `能处理 ${numbers.length} 条`);
	// 能处理的都删掉以后，最近看过的几条和没看过的全部进了正常请求。
	const last = describe(model.requests.at(-1)!.input).map(text => text.split(' ')[0]);
	assert.ok(!last.includes('收到:看过0') && last.includes('收到:看过29') && last.includes('收到:新0') && last.includes('收到:新24'));
	assert.ok(runtime.runs.contextUsage(host.memberId).usedTokens < 70_000);
	await runtime.close();
});

test('一次运行一直调用工具时，中途压缩能处理这次运行前面几轮的调用和结果，以及触发它的消息', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	/** 活动里这次运行请求了多少次（变了才记）。 */
	const stats: string[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.activity' || event.memberId !== host.memberId || !event.activity) return;
		const count = String(event.activity.run.requestCount);
		if (count !== stats.at(-1)) stats.push(count);
	});
	model.script = (_, index, request) => {
		if (isCompaction(request)) return { output: proposal([{ op: 'prune', ids: processable(request) }]), outputDurationMs: 3000, usage: { outputTokens: 150 } };
		// 第三次调用报告的输入到了七成：下一次请求前压缩。
		return index < 3 ? { outputDurationMs: 200, output: [sendCall(`c${index}`, human, `第${index}步`)], usage: { inputTokens: index === 2 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } } : [];
	};
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '查一下'.repeat(9_000));
	await runtime.runs.idle();

	const [optimization] = model.requests.filter(isCompaction);
	const results = runtime.timeline.all(host.memberId).filter(item => item.kind === 'model_output').map(item => item.itemId);
	const message = runtime.timeline.all(host.memberId).find(item => item.kind === 'message')!;
	// 中途压缩的请求也属于这次运行：每完成一次请求（包括压缩请求）推一次统计，所以第五次请求完成时统计里已经有 5 次请求。
	assert.deepEqual(stats, ['0', '1', '2', '3', '4', '5']);
	// 第三步的结果没看过，第二步是最近看过的一组，都不能处理；消息和第一步能处理。
	assert.deepEqual(processable(optimization!), [message.itemId, results[0]]);
	assert.ok(taskOf(optimization!).includes(`- Content numbered ${results[1]} and after it is recent content and must not be handled this time.`));
	const last = describe(model.requests.at(-1)!.input);
	assert.deepEqual(last.map(text => text.split(':')[0]), ['调用', '结果', '调用', '结果']);
	assert.deepEqual(last.filter(text => text.startsWith('调用')), ['调用:第1步', '调用:第2步']);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`), ['response/completed/5']);
	assert.deepEqual(runtime.runs.list(host.memberId)[0]?.outputSpeed, { outputTokens: 180, durationMs: 3600, requests: 4 });
	const card = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.equal(card?.optimization.requests[0]?.outputDurationMs, 3000);
	await runtime.close();
});

test('最近看过的内容按组往前算到上下文长度的 5%，跨过线的那组整组算进去，调用和结果不分开', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index, request) => {
		if (isCompaction(request)) return proposal([{ op: 'prune', ids: processable(request) }]);
		// 调用工具，再回复一句：回复跟着调用那一组。回复报告的输入到了七成，运行结束时压缩。
		return index === 0 ? [sendCall('c1', human, '收到')] : { output: [say('好')], usage: { inputTokens: 75_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	// 每条约 2000 token；上下文长度的 5% 是 5000。
	for (let index = 0; index < 10; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1333)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	const [optimization] = model.requests.filter(isCompaction);
	const messages = runtime.timeline.all(host.memberId).filter(item => item.kind === 'message').map(item => item.itemId);
	// 往前：调用那一组，第 9、8 条还不到 5000，第 7 条跨过线，整条算进去。
	assert.deepEqual(processable(optimization!), messages.slice(0, 7));
	assert.ok(taskOf(optimization!).includes(`- Content numbered ${messages[7]} and after it is recent content and must not be handled this time.`));
	// 时间线部分以「调用、结果、输出」结尾，任务说明排在最后一项（describe 只看时间线部分）。
	assert.deepEqual(describe(optimization!.input).slice(-3).map(text => text.split(':')[0]), ['调用', '结果', '输出']);
	assert.equal((optimization!.input.at(-1) as any).role, 'developer');
	assert.equal(runtime.timeline.all(host.memberId).filter(item => item.contextState === 'pruned').length, 7);
	await runtime.close();
});

test('能处理的摘要超过上下文长度的四分之一时必须处理其中一部分；摘要的长度按整份方案算，单条可以比原来长', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const proposals: ((numbers: number[]) => object[])[] = [
		// 第一次压缩：先给一份摘要合计太长的，再给一份合规的，第二条摘要比它代替的那条长，靠删掉的抵掉。
		numbers => [{ op: 'summarize', ids: numbers.slice(0, 30), summary: 'S'.repeat(160_000) }],
		numbers => [
			{ op: 'summarize', ids: numbers.slice(0, 30), summary: 'S'.repeat(120_000) },
			{ op: 'summarize', ids: [numbers[30]], summary: 'T'.repeat(8_000) },
			{ op: 'prune', ids: numbers.slice(31) },
		],
		// 第二次压缩：摘要已经超过四分之一，先只删别的，再删掉第二条摘要。
		numbers => [{ op: 'prune', ids: numbers.slice(-1) }],
		numbers => [{ op: 'prune', ids: [numbers[1]] }],
	];
	// 看长消息的两次运行报告的输入不多；之后两次运行结束时都到了七成，各压缩一次。
	// 后两次实报均到达七成；整理后不再把原来的整包比例套在剩余摘要上。
	model.script = (_, _index, request) => isCompaction(request)
		? proposal(proposals.shift()!(processable(request)))
		: { output: [say('好')], usage: { inputTokens: describe(request.input).at(-1)!.includes('讨论') ? 1_000 : 72_000, cachedTokens: 0, outputTokens: 10 } };
	runtime.runs.start();
	for (const batch of [0, 1]) {
		runtime.runs.pause(host.memberId);
		for (let index = 0; index < 20; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${batch * 20 + index}条 ${'讨论'.repeat(1000)}`);
		runtime.runs.resume(host.memberId);
		await runtime.runs.idle();
	}
	for (const text of ['整理一下', '继续']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}

	const optimizations = model.requests.filter(isCompaction);
	assert.equal(optimizations.length, 4);
	const problemsOf = (request: IModelRequest) => String((request.input.at(-1) as any).content[0].text);
	assert.match(problemsOf(optimizations[1]!), /- The summaries in this plan are not substantially shorter than the content they replace and delete/);
	assert.doesNotMatch(taskOf(optimizations[0]!), /Earlier summaries already take/);
	assert.match(taskOf(optimizations[2]!), /- Earlier summaries already take about \d+% of the context length, more than a quarter: this time you must merge, trim or delete some of them./);
	assert.match(problemsOf(optimizations[3]!), /- Earlier summaries take about \d+% of the context length, more than a quarter, but this plan handles none of them/);
	const summaries = runtime.timeline.all(host.memberId).filter(item => item.kind === 'summary');
	assert.deepEqual(summaries.map(item => item.contextState), ['visible', 'pruned']);
	await runtime.close();
});

test('换了上下文更短的模型、看过的内容本身就放不下时分段压缩：只带最早的一段，直到低于七成', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'big', contextWindow: 1_000_000 }, { model: 'small', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request) }]) : [];
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 60; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `看过${index} ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	assert.equal(model.requests.filter(isCompaction).length, 0);

	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'small' } } });
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '换模型了');
	await runtime.runs.idle();

	const optimizations = model.requests.filter(isCompaction);
	assert.ok(optimizations.length >= 1);
	const received = describe(optimizations[0]!.input).map(text => text.split(' ')[0]);
	assert.match(taskOf(optimizations[0]!), /- The context is too long, so only part of it is provided this time; more content follows it./);
	assert.doesNotMatch(taskOf(optimizations[0]!), /and after it/);
	assert.equal(received[0], '收到:看过0');
	assert.ok(!received.includes('收到:看过59') && !received.includes('收到:换模型了'));
	assert.deepEqual(describe(model.requests.at(-1)!.input).at(-1), '收到:换模型了');
	assert.ok(runtime.runs.contextUsage(host.memberId).usedTokens < 70_000);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status), ['completed', 'completed']);
	await runtime.close();
});

test('没看过的内容超过四成五时从最早的拿出上下文：先拿不唤醒的，放一条带编号的说明，原文查历史还能查到', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const group = runtime.groups.create(human.memberId, '讨论', [host.memberId]);
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '你好');
	await runtime.runs.idle();
	runtime.runs.pause(host.memberId);
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '先看这个');
	for (let index = 0; index < 40; index++) runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	const last = model.requests.at(-1)!;
	const inputs = last.input.map(raw => raw as Record<string, any>);
	const notes = inputs.map(item => String(item['content']?.[0]?.text ?? '')).filter(text => text.includes('too much content'));
	assert.equal(notes.length, 1);
	const index = inputs.findIndex(item => String(item['content']?.[0]?.text ?? '').includes('too much content'));
	// 说明前面一条是只写着编号的消息。
	assert.match(String(inputs[index - 1]!['content'][0].text), /^\[content \d+\]$/);
	const match = /^Omitted content \| (\d+) items \| (.+?)\nThese items were omitted from the current context because there was too much content\. The original text is still kept\.$/.exec(notes[0]!);
	assert.ok(match, notes[0]);
	assert.match(match[2]!, RANGE_TEXT);
	const count = Number(match[1]);
	assert.ok(count > 5 && count < 40, `拿掉了 ${count} 条`);
	// 会唤醒的私聊更早，但留着；说明放在第一条被拿掉的位置。
	const received = describe(last.input).map(text => text.startsWith('收到:These items') ? '说明' : text.split(' ')[0]);
	assert.deepEqual(received.slice(1, 5), ['收到:你好', '收到:先看这个', '说明', `收到:第${count}条`]);
	assert.equal(received.length, 3 + 1 + 40 - count);
	const items = runtime.timeline.all(host.memberId);
	assert.deepEqual(items.filter(item => item.contextState === 'omitted').map(item => item.kind === 'message' && runtime.messages.get(item.messageId)!.text.split(' ')[0]),
		Array.from({ length: count }, (_, index) => `第${index}条`));
	const omissions = items.filter(item => item.kind === 'omission');
	assert.equal(omissions.length, 1);
	assert.equal(omissions[0]!.kind === 'omission' && omissions[0]!.omission.rangeText, match[2]);
	assert.equal(model.requests.filter(isCompaction).length, 0);
	const context = { memberId: host.memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const { output } = await runtime.tools.call(context, 'search_history', JSON.stringify({ keywords: ['第0条'] }));
	assert.ok(output.includes('第0条'), output);
	await runtime.close();
});

test('最新的一条会唤醒的内容本身超过四成五时也留着，更早的照常拿掉', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 45_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const group = runtime.groups.create(human.memberId, '讨论', [host.memberId]);
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '先看这个');
	for (let index = 0; index < 5; index++) runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, `第${index}条 ${'讨论'.repeat(450)}`);
	// 约 2.25 万 token，超过 45k 的四成五。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `长资料 ${'资料'.repeat(14_990)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	const received = describe(model.requests.at(-1)!.input).map(text => text.startsWith('收到:These items') ? '说明' : text.split(' ')[0]);
	assert.deepEqual(received, ['说明', '收到:长资料']);
	// 拉进群聊的变动、5 条群聊消息和更早的私聊「先看这个」。
	assert.match(String((model.requests.at(-1)!.input.find(raw => String((raw as any).content?.[0]?.text).includes('too much content')) as any).content[0].text), /^Omitted content \| 7 items \| [^\n]+\nThese items were omitted from the current context because there was too much content\. The original text is still kept\.$/);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status), ['completed']);
	await runtime.close();
});

/**
 * 先用上下文很长的模型看过 250 条长消息，再换成 100k 的模型发一条私聊。模型报告的实际用量是估算的七成，
 * 中文内容常见这样。prune 从这次可以处理的编号里挑要删的。
 */
async function switchToSmallModel(t: Parameters<typeof testRuntime>[0], prune: (numbers: number[]) => number[]) {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'big', contextWindow: 1_000_000 }, { model: 'small', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	model.script = (_, _index, request) => isCompaction(request)
		? proposal([{ op: 'prune', ids: prune(processable(request)) }])
		: { output: [], usage: { inputTokens: Math.round(estimateTokens(request.input) * 0.7), cachedTokens: 0, outputTokens: 5 } };
	runtime.runs.start();
	for (let batch = 0; batch < 2; batch++) {
		runtime.runs.pause(host.memberId);
		for (let index = 0; index < 125; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `看过${batch * 125 + index} ${'讨论'.repeat(1000)}`);
		runtime.runs.resume(host.memberId);
		await runtime.runs.idle();
	}
	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'small' } } });
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '换模型了');
	await runtime.runs.idle();
	return { runtime, host, optimizations: model.requests.filter(isCompaction) };
}

test('实际用量比估算少时，分段压缩前后都按估算比较缩小了多少，一段一段压到低于七成', async t => {
	const { runtime, host, optimizations } = await switchToSmallModel(t, numbers => numbers.length > 1 ? numbers.slice(0, -1) : numbers);
	assert.ok(optimizations.length >= 3, `压了 ${optimizations.length} 轮`);
	assert.ok(runtime.runs.contextUsage(host.memberId).usedTokens < 70_000);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status), ['completed', 'completed', 'completed']);
	await runtime.close();
});

test('分段压缩连续两轮这一段缩小不到两成就停，压完仍放不下时这次运行失败', async t => {
	// 每轮只删一条。
	const { runtime, host, optimizations } = await switchToSmallModel(t, numbers => numbers.slice(0, 1));
	assert.equal(optimizations.length, 2);
	const [last] = runtime.runs.list(host.memberId);
	assert.equal(last!.status, 'failed');
	assert.match(last!.error!, /分段整理连续两轮.*超过对话模型上限 100000/);
	assert.equal(runtime.runs.cooldown(host.memberId)?.blocksReplies, true);
	await runtime.close();
});

test('分段压缩有一轮没有进展、下一轮压下来了，接着压完', async t => {
	// 第一轮只删一条，之后每段只留最后一条。
	let round = 0;
	const { runtime, host, optimizations } = await switchToSmallModel(t, numbers => ++round === 1 ? numbers.slice(0, 1) : numbers.length > 1 ? numbers.slice(0, -1) : numbers);
	assert.ok(optimizations.length >= 4, `压了 ${optimizations.length} 轮`);
	assert.ok(runtime.runs.contextUsage(host.memberId).usedTokens < 70_000);
	assert.equal(runtime.runs.list(host.memberId)[0]!.status, 'completed');
	await runtime.close();
});

test('两份合规方案都压得少：只执行第二份、停止连压，连续三次才冷却，不放行普通请求', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	// 每轮只删最前面的一条短消息，压不到七成以下。
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 1) }]) : [];
	runtime.runs.start();
	const long = (index: number) => `第${index}条 ${'讨论'.repeat(1000)}`;
	// 先看过 6 条短消息和 22 条长消息，再收到 22 条长消息。
	const batches = [
		[...Array.from({ length: 6 }, (_, index) => `好${index}`), ...Array.from({ length: 22 }, (_, index) => long(index))],
		Array.from({ length: 22 }, (_, index) => long(22 + index)),
	];
	for (const texts of batches) {
		runtime.runs.pause(host.memberId);
		for (const text of texts) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		runtime.runs.resume(host.memberId);
		await runtime.runs.idle();
	}

	const records = () => runtime.timeline.all(host.memberId).flatMap(item => item.kind === 'optimization' ? [item.optimization] : []);
	const first = records()[0]!;
	assert.equal(first.status, 'completed');
	assert.equal(first.appliedRequestId, first.requests[1]!.requestId);
	assert.ok(first.lowReduction && first.lowReduction.freedPercent === 1);
	assert.match(first.requests[0]!.retryReason!, /Much of the eligible content remains untouched/);
	assert.deepEqual(first.requests[0]!.problems, []);
	assert.match(runtime.runs.stopReason(host.memberId)!.error, /未降至/);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`), ['response/failed/2', 'response/completed/1']);
	assert.equal(runtime.runs.cooldown(host.memberId), undefined);
	for (const count of [2, 3]) {
		runtime.runs.retry(host.memberId);
		await runtime.runs.idle();
		assert.equal(records().at(-1)?.schedule?.shortfalls, count);
		assert.equal(!!runtime.runs.cooldown(host.memberId), count === 3);
	}
	assert.equal(model.requests.filter(request => !isCompaction(request)).length, 1);
	assert.match(taskOf(model.requests[3]!), /The previous compaction reduced/);
	assert.equal(runtime.timeline.all(host.memberId).filter(item => item.contextState === 'pruned').length, 3);
	await runtime.close();
});

test('低压缩的三个条件均按未取整的值判断，恰好减少一成不重问', () => {
	const request = { before: 10_000, inputTokens: 6_250, contextWindow: 10_000 };
	assert.deepEqual(assessReduction(request, 400, 1000), { freedPercent: 4, afterPercent: 60 });
	assert.equal(assessReduction(request, 401, 1000), undefined);
	assert.equal(assessReduction(request, 400, 999), undefined);
	assert.equal(assessReduction({ ...request, inputTokens: 8000 }, 1000, 1000), undefined);
	assert.deepEqual(assessReduction({ ...request, inputTokens: 14000 }, 1, 1000), { freedPercent: 1, afterPercent: 100 });
});

/** 先正常读过一批消息，下一批到达时刚超过七成，且有可整理的旧内容。 */
async function beforeRequestSetup(t: TestContext, script: Script) {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, now: () => Date.now() });
	t.after(() => runtime.close());
	const human = runtime.members.createHuman('张三');
	const { memberId } = addAi(runtime, '沈安');
	const send = (text: string) => runtime.messages.send(human.memberId, { kind: 'direct', memberId }, text);
	const records = () => runtime.timeline.all(memberId).flatMap(item => item.kind === 'optimization' ? [item.optimization] : []);
	model.script = script;
	runtime.runs.start();
	for (let batch = 0; batch < 2; batch++) {
		runtime.runs.pause(memberId);
		for (let i = 0; i < 22; i++) send(`第${batch * 22 + i}条 ${'讨论'.repeat(1000)}`);
		runtime.runs.resume(memberId);
		await runtime.runs.idle();
	}
	return { runtime, memberId, send, model, records };
}

for (const mode of ['invalid', 'upstream', 'large', 'enough'] as const) {
	test(`首份压得少时保留备选，只执行一份方案并收尾请求（${mode}）`, async t => {
		let calls = 0;
		const { runtime, memberId, model, records } = await beforeRequestSetup(t, (_, _i, req) => {
			if (!isCompaction(req)) return [];
			const ids = processable(req);
			if (++calls === 1) return [
				...(mode === 'large' ? [say(' '.repeat(200_000))] : []),
				...proposal([{ op: 'prune', ids: ids.slice(0, 1) }], [{ op: 'memory_add', text: '第一份记忆' }]),
			];
			if (mode === 'upstream') throw new ModelError('server', '模拟服务失败', false);
			return proposal([{ op: 'prune', ids: ids.slice(1) }, ...(mode === 'invalid' ? [{ op: 'prune', ids: [99999] }] : [])]);
		});
		const [record] = records();
		assert.equal(record!.status, 'completed');
		assert.equal(record!.requests.length, mode === 'large' ? 1 : 2);
		assert.equal(record!.appliedRequestId, record!.requests[mode === 'enough' ? 1 : 0]!.requestId);
		assert.equal(!!record!.lowReduction, mode !== 'enough');
		assert.equal(!!record!.fallbackReason, mode !== 'enough');
		assert.equal(runtime.memories.read(memberId).includes('第一份记忆'), mode !== 'enough');
		assert.equal(model.requests.filter(req => !isCompaction(req)).length, mode === 'enough' ? 2 : 1);
		assert.equal(runtime.db.get(`SELECT 1 FROM model_requests WHERE status='running'`), undefined);
		if (mode === 'upstream') {
			assert.equal(record!.requests[1]!.error, '调用模型出错');
			assert.equal(runtime.runs.usage({ memberId }).failedRequests, 1);
		}
	});
}

test('手动压缩：不管有没有到七成压一轮；全是最近的内容时不能压缩', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]) : [];
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 33; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	assert.equal(runtime.runs.contextUsage(host.memberId).optimizeProblem, '均为最近的内容，无法压缩');
	assert.throws(() => runtime.runs.optimize(host.memberId), /均为最近的内容，无法压缩/);

	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	const before = runtime.runs.contextUsage(host.memberId);
	assert.equal(before.optimizeProblem, null);
	assert.ok(before.usedTokens < 140_000);
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();

	const optimizations = model.requests.filter(isCompaction);
	assert.equal(optimizations.length, 1);
	// 都看过了，最近的约 5% 不能处理。
	assert.match(taskOf(optimizations[0]!), /and after it is recent content and must not be handled this time/);
	assert.doesNotMatch(taskOf(optimizations[0]!), /only part of it is provided/);
	assert.equal(runtime.timeline.all(host.memberId).filter(item => item.contextState === 'pruned').length, 10);
	// 查看图片的定义随请求提供，压缩后不依赖历史里的工具说明。
	const tools = model.requests[0]!.tools;
	assert.ok(tools.some(tool => tool.name === 'view_image'));
	assert.deepEqual(optimizations[0]!.tools, tools);
	assert.deepEqual((await runtime.runs.contextPreview(host.memberId)).tools, tools);
	assert.ok(runtime.runs.contextUsage(host.memberId).usedTokens < before.usedTokens);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}`), ['optimization/completed', 'response/completed']);
	await runtime.close();
});

test('压缩处理掉了没做完的计划：放回计划说明，排在这次压缩的卡片后面、不唤醒成员；下次请求在末尾看到计划原文', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const target = { kind: 'direct', memberId: host.memberId } as const;
	const items = [{ text: '订会议室', status: 'completed' }, { text: '发通知', status: 'in_progress' }];
	const plan = { type: 'function_call', call_id: 'p1', name: 'update_plan', arguments: JSON.stringify({ items }) } as const;
	model.script = (_, index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request) }]) : index === 0 ? [plan] : [];
	runtime.runs.start();
	runtime.messages.send(human.memberId, target, '订会议室，再发个通知');
	await runtime.runs.idle();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 33; index++) runtime.messages.send(human.memberId, target, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	const requests = model.requests.length;
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();

	// 只有压缩请求，放回的计划说明不唤醒成员。
	assert.deepEqual(model.requests.slice(requests).map(isCompaction), [true]);
	const all = runtime.timeline.all(host.memberId);
	assert.equal(all.find(item => item.kind === 'model_output' && item.output['call_id'] === 'p1')!.contextState, 'pruned');
	assert.deepEqual(all.slice(-3).map(item => item.kind), ['optimization', 'pruning', 'plan']);

	runtime.messages.send(human.memberId, target, '进展如何');
	await runtime.runs.idle();
	const tail = withoutNumbers(timelineOf(model.requests.at(-1)!.input)).slice(-2).map(raw => String((raw as any).content[0].text));
	assert.match(tail[0]!, /^Plan \| Restored after compaction\nLast updated: [^\n]+\nRestored: [^\n]+\nUnchanged for: less than 1 minute\n\n\{"items":\[\{"text":"订会议室","status":"completed"\},\{"text":"发通知","status":"in_progress"\}\]\}$/);
	assert.match(tail[1]!, /进展如何/);
	await runtime.close();
});

test('整理任务末尾用类型定义和字母编号示意分事项摘要，实际方案须为合法 JSON', async t => {
	const { memberId, build, optimizer } = await calibratedSetup(t, 2, 74_000, 0);
	const request = build(100_000);
	const task = compactionTaskOf(request)!;
	assert.match(task, /Return only one valid JSON object.*ops and memory.*Do not call any tool.*No Markdown.*$/);
	assert.match(task, /Plan = .*"ops": \(Summarize \| Prune\)\[\].*"memory": \(MemoryAdd \| MemoryReplace\)\[\]/);
	assert.match(task, /Summarize = .*"ids": integer\[\].*"summary": string, "keywords": string\[\]/);
	assert.match(task, /Prune = .*"ids": integer\[\]/);
	assert.match(task, /MemoryAdd = .*"text": string/);
	assert.match(task, /MemoryReplace = .*"old_text": string, "new_text": string/);
	assert.match(task, /AAA, BBB, etc\. in ids represent content numbers.*positive integers.*eligible content-number messages.*depend on the content, not the example/);
	assert.doesNotMatch(task.slice(task.lastIndexOf('Example (structure only)')), /\b(replace|substitute|fill in)\b/i);

	const structure = task.slice(task.lastIndexOf('{"ops":['), task.lastIndexOf('\n'));
	assert.deepEqual(optimizer.check(memberId, request, [say(structure)]).problems, [compactionPrompt.problems.invalidJson]);
	// 只有测试把字母映射到本次可用的编号，确认示例的其余结构能通过真实校验。
	const ids = request.groups.keys();
	const labels = new Set<string>();
	const plan = structure.replace(/"ids":\[([^\]]*)\]/g, (_, list: string) => {
		const group = list.split(',').map(label => {
			assert.match(label, /^[A-Z]+$/);
			assert.ok(!labels.has(label));
			labels.add(label);
			return ids.next().value;
		});
		return '"ids":' + JSON.stringify(group);
	});
	const result = optimizer.check(memberId, request, [say(plan)]);
	assert.deepEqual(result.problems, []);
	assert.deepEqual(result.memory, []);
	assert.deepEqual(result.context.map(op => op.op), ['summarize', 'summarize', 'prune']);
	const summaries = result.context.filter(op => op.op === 'summarize');
	assert.notEqual(summaries[0]!.numbers.length, summaries[1]!.numbers.length);
	assert.ok(summaries.every(op => op.keywords.length > 0));
});

test('压缩的经过推给网页端、记进压缩记录：只推思考，activity 写第几次请求；自动重试过的错误记下；暂停时记一条停止的，带着推出来的思考', async t => {
	let compactions = 0;
	let requested = () => {};
	const client: IModelClient = {
		async respond(request, signal, onDelta) {
			await Promise.resolve();
			if (!isCompaction(request)) return { output: [], usage: undefined };
			// 第一次压缩想到一半，一直等到被暂停。
			if (++compactions === 1) {
				onDelta('reasoning', '想到一半');
				return new Promise<IModelResponse>((_resolve, reject) => {
					requested();
					signal.addEventListener('abort', () => reject(signal.reason), { once: true });
				});
			}
			onDelta('reasoning', '先看');
			onDelta('text', '{');
			// 第二次压缩：第一次请求断了，重试拿到的方案指向不存在的内容，带着不合规的地方再请求一次。
			if (compactions === 2) throw new ModelError('http_503', '模型服务返回 503', { source: 'sdk.http', httpStatus: 503 });
			if (compactions === 3) {
				const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: '先看旧内容' }], encrypted_content: '加密' };
				return { output: [reasoning, ...proposal([{ op: 'prune', ids: [9999] }])], usage: { inputTokens: 900, cachedTokens: 800, outputTokens: 30 } };
			}
			return { output: proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]), usage: undefined };
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: client });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const deltas: string[] = [];
	const requestNumbers: (number | null)[] = [];
	const outputs: string[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type === 'run.delta' && event.memberId === host.memberId) deltas.push(`${event.kind}:${event.attempt}:${event.delta}`);
		if (event.type === 'member.activity' && event.activity?.phase === 'optimizing' && event.activity.output) {
			outputs.push(`${event.activity.request?.attempt}:${event.activity.output.type}`);
		}
		// 推送已完成的请求会再发一次活动，第几次请求没变；只在变了的时候记。
		if (event.type === 'member.activity' && event.activity?.phase === 'optimizing' && event.activity.optimizationRequest !== requestNumbers.at(-1)) requestNumbers.push(event.activity.optimizationRequest);
	});
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 33; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	const reached = new Promise<void>(resolve => { requested = resolve; });
	runtime.runs.optimize(host.memberId);
	await reached;
	runtime.runs.pause(host.memberId);
	await runtime.runs.idle();
	runtime.runs.resume(host.memberId);
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();

	// 输出的是方案的 JSON，不推。自动重试的那次 attempt 是 2。
	assert.deepEqual(deltas, ['reasoning:1:想到一半', 'reasoning:1:先看', 'reasoning:2:先看', 'reasoning:1:先看']);
	assert.deepEqual(requestNumbers, [null, 1, null, 1, 2]);
	assert.deepEqual(outputs, ['1:reasoning', '1:reasoning', '1:text', '2:reasoning', '2:text', '1:reasoning', '1:text']);
	const records = runtime.timeline.all(host.memberId).flatMap(item => item.kind === 'optimization' ? [item.optimization] : []);
	assert.deepEqual(records.map(record => `${record.trigger}/${record.status}/${record.error}`), ['manual/stopped/已暂停', 'manual/completed/null']);
	assert.deepEqual(records[0]!.requests.map(request => [request.reasoning, request.output]), [['', null]]);
	assert.equal(records[0]!.estimate.after, null);
	const [first, second] = records[1]!.requests;
	assert.ok(first!.predictedInputTokens && second!.predictedInputTokens && second!.predictedInputTokens < first!.predictedInputTokens);
	assert.deepEqual({ ...first!, requestId: 0 }, {
		target: { provider: 'test', model: 'fake', window: 200_000 }, predictedInputTokens: first!.predictedInputTokens, inputBudgetTokens: first!.predictedInputTokens,
		requestId: 0, status: 'completed', retryMode: 'full', reasoning: '先看旧内容', output: JSON.stringify({ ops: [{ op: 'prune', ids: [9999] }], memory: [] }), problemCount: 1, problems: ['No summarize or prune operation can be applied', 'Nonexistent content numbers in summarize or prune operations (1): 9999'],
		retries: [], automaticRetries: 1, formatFallbackRequestIds: [], inputTokens: 900, cachedTokens: 800, outputTokens: 30,
	});
	assert.deepEqual([second!.problems, second!.retries], [[], []]);
	await runtime.close();
});

test('压缩进行中把已完成的请求推给网页端：第二次请求还在进行时，活动里带着第一次的思考、输出和不合规的地方；整轮结束后照旧写进压缩记录', async t => {
	let compactions = 0;
	let reached = () => {};
	const reachedSecond = new Promise<void>(resolve => { reached = resolve; });
	let release = () => {};
	const released = new Promise<void>(resolve => { release = resolve; });
	const client: IModelClient = {
		async respond(request, _signal, onDelta) {
			await Promise.resolve();
			if (!isCompaction(request)) return { output: [], usage: undefined };
			compactions++;
			// 第一次的方案指向不存在的内容，带着不合规的地方再请求一次。
			if (compactions === 1) {
				const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: '先看旧内容' }], encrypted_content: '加密' };
				return { output: [reasoning, ...proposal([{ op: 'prune', ids: [9999] }])], usage: { inputTokens: 900, cachedTokens: 800, outputTokens: 30 } };
			}
			// 第二次停在生成中，等断言完再放行。
			onDelta('reasoning', '重新想');
			reached();
			await released;
			return { output: proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]), usage: undefined };
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: client, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const activities: IMemberActivity[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type === 'member.activity' && event.memberId === host.memberId && event.activity) activities.push(event.activity);
	});
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 33; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	const before = activities.length;
	runtime.runs.optimize(host.memberId);
	await reachedSecond;

	// 第二次请求还在进行：活动里带着第一次请求已完成的经过。
	const live = runtime.runs.activity(host.memberId)!;
	assert.equal(live.phase, 'optimizing');
	assert.equal(live.optimizationRequest, 2);
	assert.equal(live.optimizationRequests.length, 1);
	const [first] = live.optimizationRequests;
	assert.equal(first!.reasoning, '先看旧内容');
	assert.equal(first!.output, JSON.stringify({ ops: [{ op: 'prune', ids: [9999] }], memory: [] }));
	assert.deepEqual(first!.problems, ['No summarize or prune operation can be applied', 'Nonexistent content numbers in summarize or prune operations (1): 9999']);
	assert.deepEqual(first!.retries, []);
	assert.deepEqual([first!.inputTokens, first!.cachedTokens, first!.outputTokens], [900, 800, 30]);
	// 这一轮到现在的活动：开始（还没发请求）、第 1 次请求、第 2 次请求。
	const round = () => activities.slice(before).filter(activity => activity.phase === 'optimizing');
	assert.deepEqual(round().map(activity => activity.optimizationRequest), [null, 1, 1, 2, 2, 2]);
	assert.equal(round().at(-1)?.request?.streaming, true);
	assert.deepEqual(live.output, { type: 'reasoning' });
	// 「第 2 次请求」和第 1 次已完成的经过在同一条活动里，不分两条发：页面不会有一帧显示「第 2 次请求」却没有第 1 次。
	const second = round().at(-1)!;
	assert.equal(second.optimizationRequests.length, 1);
	assert.equal(second.optimizationRequests[0]!.requestId, first!.requestId);
	assert.equal(second.since, live.since);

	release();
	await runtime.runs.idle();
	assert.equal(runtime.runs.activity(host.memberId), undefined);
	// 第 2 次响应回来后又推了一次（带着两次已完成的请求）：还是同一步，since 不变，网页端正在显示的流式思考不会断。
	assert.deepEqual(round().map(activity => activity.optimizationRequest), [null, 1, 1, 2, 2, 2, 2]);
	assert.equal(round().at(-1)!.since, round().at(-2)!.since);
	assert.equal(round().at(-1)!.optimizationRequests.length, 2);
	assert.equal(round().at(-1)!.output, null);
	// 结束后照旧写进压缩记录，两次请求都在。
	const record = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	assert.equal(record.optimization.status, 'completed');
	assert.deepEqual(record.optimization.requests.map(request => request.reasoning), ['先看旧内容', '']);
	await runtime.close();
});

/** 输入里的思考和工具调用，按先后：思考原样，调用写成 call_id。 */
function reasoningOf(input: readonly object[]): (object | string)[] {
	return input.flatMap((raw): (object | string)[] => {
		const item = raw as Record<string, any>;
		return item['type'] === 'reasoning' ? [item] : item['type'] === 'function_call' ? [String(item['call_id'])] : [];
	});
}

const FOREIGN = { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'This step was produced by another model, which left no reasoning to carry over.' }] };

test('换了模型：别的模型的思考去掉加密，有明文带明文、没有明文带摘要，调用了工具却没有思考的补一句说明；同一个模型的照原样带回', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'a' }, { model: 'b' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index) => [
		[{ type: 'reasoning', id: 'rs_0', summary: [{ type: 'summary_text', text: '先回复张三' }], encrypted_content: '加密a0' }, sendCall('c0', human, '收到')],
		[{ type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: '再补充一句' }], encrypted_content: '加密a1' }, sendCall('c1', human, '补充')],
		[sendCall('c2', human, '最后一句')],
		[],
		[{ type: 'reasoning', id: 'rs_4', summary: [], encrypted_content: '加密b4' }, say('好')],
	][index] ?? [];
	const fromHuman = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	runtime.runs.start();
	await fromHuman('在吗');
	runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
	await fromHuman('还在吗');
	await fromHuman('再问一次');

	const [, , , sameModel, switched, after] = model.requests;
	assert.deepEqual([sameModel!.model, switched!.model, after!.model], ['a', 'b', 'b']);
	// 同一个模型：照原样带回，只去掉 id。
	assert.deepEqual(reasoningOf(sameModel!.input), [
		{ type: 'reasoning', summary: [{ type: 'summary_text', text: '先回复张三' }], encrypted_content: '加密a0' }, 'c0',
		{ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: '再补充一句' }], encrypted_content: '加密a1' }, 'c1',
		'c2',
	]);
	assert.deepEqual(reasoningOf(switched!.input), [
		{ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: '先回复张三' }] }, 'c0',
		{ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: '再补充一句' }] }, 'c1',
		FOREIGN, 'c2',
	]);
	// 换过去的模型自己的思考，照原样带回给它。
	assert.deepEqual(reasoningOf(after!.input).at(-1), { type: 'reasoning', summary: [], encrypted_content: '加密b4' });
	await runtime.close();
});

test('运行中途改了模型，从下一次请求开始用新的', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'a' }, { model: 'b' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index) => {
		if (index > 0) return [];
		runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
		return [sendCall('c0', human, '收到')];
	};
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();

	assert.deepEqual(model.requests.map(request => request.model), ['a', 'b']);
	assert.deepEqual(reasoningOf(model.requests[1]!.input), [FOREIGN, 'c0']);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status), ['completed']);
	await runtime.close();
});

test('停在工具结果上时，重试、恢复不需要新内容就接着运行，停下时的调用和结果没看过、不能压缩；别的时候不因此运行', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	let fail = true;
	let prune = false;
	const last = (request: IModelRequest) => timelineOf(request.input).at(-1) as Record<string, any>;
	model.script = (_, _index, request) => {
		if (isCompaction(request)) return proposal([{ op: 'prune', ids: prune ? processable(request) : [9999] }]);
		// 看到工具结果的那次请求：出错，或者接着做完。
		if (last(request)['type'] === 'function_call_output') {
			if (fail) throw new ModelError('server', '模型服务返回 500', false);
			return [];
		}
		// 订会议室：调用工具，报告的输入到了七成，下一次请求前要压缩。
		if (String(last(request)['content'][0].text).includes(ORDER)) {
			return { output: [sendCall('c1', human, '订好了')], usage: { inputTokens: 75_000, cachedTokens: 0, outputTokens: 10 } };
		}
		return { output: [say('你好呀')], usage: { inputTokens: 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	const fromHuman = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	const statuses = () => runtime.runs.list(host.memberId).map(run => run.status).reverse();
	const lastResponse = () => model.requests.filter(request => !isCompaction(request)).at(-1)!;
	runtime.runs.start();
	await fromHuman('你好'.repeat(14_000));
	await fromHuman(LONG_ORDER);
	assert.deepEqual(statuses(), ['completed', 'failed']);
	assert.deepEqual(runtime.runs.stopReason(host.memberId), { runId: 2, status: 'failed', error: '上下文整理失败：No summarize or prune operation can be applied；Nonexistent content numbers in summarize or prune operations (1): 9999', issue: { code: 'optimization_failed' } });

	// 不是用户恢复、重试时，不因此运行。
	runtime.runs.wake(host.memberId);
	await runtime.runs.idle();
	assert.deepEqual(statuses(), ['completed', 'failed']);

	fail = false;
	prune = true;
	// 首次整理失败停止回复，用户可以立即重试。
	runtime.runs.retry(host.memberId);
	await runtime.runs.idle();
	assert.deepEqual(statuses(), ['completed', 'failed', 'completed']);
	assert.equal(runtime.runs.stopReason(host.memberId), undefined);
	// 接着运行的请求末尾就是停下时的工具结果，没有新内容。
	assert.equal(last(lastResponse())['type'], 'function_call_output');
	// 压缩时停下时的调用和结果没看过，它和前面最近看过的一组（订会议室）不能处理，更早的照常处理。
	const order = runtime.timeline.all(host.memberId).filter(item => item.kind === 'message')[1]!;
	assert.ok(taskOf(model.requests.filter(isCompaction).at(-1)!).includes(`- Content numbered ${order.itemId} and after it`));
	// 第一次运行请求前的压缩两次都指向不存在的内容，出错后停止：出错的压缩也有记录，排在后来那次成功的前面。
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => `${item.kind}/${item.contextState}`), [
		'message/pruned', 'model_output/pruned', 'message/visible', 'model_output/visible', 'tool_result/visible', 'optimization/visible', 'optimization/visible', 'pruning/visible', 'model_output/unreturned',
	]);
	const failed = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.ok(failed?.kind === 'optimization');
	assert.equal(failed.optimization.status, 'failed');
	assert.equal(failed.optimization.error, 'No summarize or prune operation can be applied；Nonexistent content numbers in summarize or prune operations (1): 9999');
	assert.equal(failed.optimization.estimate.after, null);
	assert.deepEqual(failed.optimization.requests.map(request => request.problems), [['No summarize or prune operation can be applied', 'Nonexistent content numbers in summarize or prune operations (1): 9999'], ['No summarize or prune operation can be applied', 'Nonexistent content numbers in summarize or prune operations (1): 9999']]);
	// 已经接着做完了，再点重试拒绝过期操作。
	assert.throws(() => runtime.runs.retry(host.memberId, 2), /已变更/);
	await runtime.runs.idle();
	assert.equal(statuses().length, 3);

	// 恢复暂停也一样。
	fail = true;
	await fromHuman(ORDER);
	assert.equal(statuses().at(-1), 'failed');
	fail = false;
	runtime.runs.pause(host.memberId);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	assert.equal(statuses().at(-1), 'completed');
	assert.equal(last(lastResponse())['type'], 'function_call_output');
	await runtime.close();
});

test('读取工具结果的请求已开始：重启标记结果未知，用户重试也不重复执行工具', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index) => {
		if (index === 0) return [sendCall('c1', human, '收到')];
		if (index === 1) {
			// 看到工具结果的那次请求时运行时退出。
			void runtime.runs.shutdown();
			throw new Error('请求被中止');
		}
		return [];
	};
	const statuses = () => runtime.runs.list(host.memberId).map(run => `${run.status}${run.error ? `(${run.error})` : ''}`).reverse();
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();
	assert.deepEqual(statuses(), ['running']);

	runtime.runs.start();
	await runtime.runs.idle();
	assert.deepEqual(statuses(), ['stopped(运行中断，未确认上游结果)']);
	assert.equal(model.requests.length, 2);
	runtime.runs.retry(host.memberId, runtime.runs.stopReason(host.memberId)?.runId);
	await runtime.runs.idle();
	assert.deepEqual(statuses(), ['stopped(运行中断，未确认上游结果)', 'completed']);
	assert.equal(runtime.runs.stopReason(host.memberId), undefined);
	assert.equal(model.requests.length, 3);
	assert.equal(runtime.timeline.all(host.memberId).filter(item => item.kind === 'tool_result' && item.result.callId === 'c1').length, 1);
	await runtime.close();
});

test('多个工具的结果全部到齐后才继续，正常运行时不会多起一次运行', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index) => index === 0
		? [sendCall('c1', human, '一'), sendCall('c2', human, '二')]
		: [say('都好了')];
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '做两件事');
	await runtime.runs.idle();
	const results = runtime.timeline.all(host.memberId).filter(item => item.kind === 'tool_result');
	assert.deepEqual(results.map(item => item.result.callId).sort(), ['c1', 'c2']);
	assert.equal(model.requests.length, 2);
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status), ['completed']);
	assert.equal(runtime.timeline.hasPendingWake(host.memberId), false);
	await runtime.close();
});

test('补齐缺失的工具结果时，已读结果并失败的请求保持停止', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	model.script = (_, index) => {
		if (index === 0) return [sendCall('c1', human, '一'), sendCall('c2', human, '二')];
		if (index === 1) throw new ModelError('server', '模型服务返回 500', false);
		return [];
	};
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '做两件事');
	await runtime.runs.idle();
	const results = () => runtime.timeline.all(host.memberId).filter(item => item.kind === 'tool_result');
	assert.deepEqual(results().map(item => item.result.callId).sort(), ['c1', 'c2']);
	assert.equal(runtime.timeline.hasPendingWake(host.memberId), false);

	// 模拟进程在把结果写全之前被强杀：停掉调度后删掉一条结果，下次启动时必须补齐。
	await runtime.runs.shutdown();
	const missing = results()[0]!;
	runtime.db.run('DELETE FROM timeline_items WHERE item_id = ?', missing.itemId);
	assert.equal(runtime.timeline.wakeToolRoundIfComplete(host.memberId, missing.requestId), false);

	runtime.runs.start();
	assert.deepEqual(results().map(item => item.result.callId).sort(), ['c1', 'c2']);
	assert.equal(results().find(item => item.result.callId === missing.result.callId)?.result.isError, true);
	assert.equal(results().length, 2);
	await runtime.runs.idle();
	assert.deepEqual(runtime.runs.list(host.memberId).map(run => run.status).reverse(), ['failed']);
	assert.equal(model.requests.length, 2);
	await runtime.close();
});

test('上下文用量：各部分加起来等于已用；运行中、历史不满 48k 时不能手动压缩', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	const problems: (string | null)[] = [];
	model.script = (_, index) => {
		problems.push(runtime.runs.contextUsage(host.memberId).optimizeProblem);
		return { output: [say('好')], usage: { inputTokens: index === 0 ? 30_000 : 200_000, cachedTokens: 0, outputTokens: 5 } };
	};
	const total = (usage: IContextUsageInfo) => Object.values(usage.categories).reduce((sum, tokens) => sum + tokens, 0);
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '你好' });
	await runtime.runs.idle();

	const small = runtime.runs.contextUsage(host.memberId);
	assert.equal(small.contextWindow, 1_000_000);
	// 上次请求报告的 30000，加上之后的输出「好」的估算。
	assert.ok(small.usedTokens > 30_000 && small.usedTokens < 30_100);
	assert.equal(total(small), small.usedTokens);
	assert.equal(small.historyTokens, small.categories.incoming + small.categories.toolCalls + small.categories.outputs + small.categories.summaries);
	assert.match(small.optimizeProblem!, /^历史内容 .+，达到 48k 后才能压缩$/);
	assert.throws(() => runtime.runs.optimize(host.memberId), /达到 48k 后才能压缩/);

	for (let index = 0; index < 3; index++) runtime.timeline.appendUserInput(host.memberId, { text: '长'.repeat(30_000) });
	await runtime.runs.idle();
	const large = runtime.runs.contextUsage(host.memberId);
	assert.equal(total(large), large.usedTokens);
	assert.ok(large.historyTokens >= 48_000);
	assert.equal(large.optimizeProblem, null);
	assert.deepEqual(problems, Array(3).fill('正在运行，请在运行结束后再压缩'));
	await runtime.close();
});

test('用量以模型报告的实际输入为准；上游不计思考时，压缩后不低于其余内容的估算', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	const used = () => runtime.runs.contextUsage(host.memberId).usedTokens;
	/** 这个假模型现在会怎么数：其余内容按估算计，思考不计（实测 minimax-m4 就是这样）。 */
	const counted = (input: readonly object[], tools: readonly object[]) =>
		estimateTokens([...input, ...tools].filter(item => (item as Record<string, unknown>)['type'] !== 'reasoning'));
	/** 现在的上下文按这个假模型的口径是多少。 */
	const countedNow = () => {
		const current = member();
		return optimizer.fixedTokens(current, context.prefix(current)) + estimateSplit(context.units(host.memberId).flatMap(unit => unit.input)).other;
	};
	model.script = (_, _index, request) => ({
		output: [think('rs_1'), say('好')],
		usage: { inputTokens: counted(request.input, request.tools), cachedTokens: 0, outputTokens: 5 },
	});
	runtime.runs.start();
	for (const text of ['一', '二', '三']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}
	// 用量跟着模型报告的数字走，不跟着估算走；思考占的比例稳定时，两者基本相等。
	assert.ok(used() >= countedNow(), `用量 ${used()} 低于这个模型会数的 ${countedNow()}`);
	assert.ok(used() <= countedNow() * 1.05, `用量 ${used()} 远高于这个模型会数的 ${countedNow()}`);

	// 删掉全部思考（相当于压缩只压掉了思考）：旧的请求组已不完整，必须重算剩余内容，不能沿用整包折扣。
	const units = context.units(host.memberId);
	const reasoning: number[] = [];
	for (const unit of units) {
		for (const item of unit.items) {
			if (item.kind !== 'model_output') continue;
			const row = runtime.db.get<{ payload: string }>('SELECT payload_json AS payload FROM timeline_items WHERE item_id = ?', item.itemId);
			if (JSON.parse(row!.payload).type === 'reasoning') reasoning.push(item.itemId);
		}
	}
	assert.ok(reasoning.length >= 3, `应当有几条思考：${reasoning.length}`);
	runtime.timeline.setContextState(host.memberId, reasoning, 'pruned', null);
	assert.equal(used(), countedNow());
	await runtime.close();
});

test('真实报告不受整体倍率限制；换了模型按新输入重算', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }, { model: 'other', contextWindow: 1_000_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	const used = () => runtime.runs.contextUsage(host.memberId).usedTokens;
	const whole = () => optimizer.estimate(member(), context.prefix(member()));
	let reported = 0;
	// 这次报告的是估算的一半；之后换模型，比值不再作数。
	model.script = (_, _index, request) => {
		reported = Math.round((estimateTokens(request.input) + estimateTokens(request.tools)) / 2);
		return { output: [say('好')], usage: { inputTokens: reported, cachedTokens: 0, outputTokens: 5 } };
	};
	runtime.runs.start();
	for (const text of ['一', '二', '三']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}
	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'other' } } });
	const units = context.units(host.memberId);
	runtime.timeline.setContextState(host.memberId, units.slice(0, -2).flatMap(unit => unit.items.map(item => item.itemId)), 'pruned', null);
	// 换了模型并裁剪旧内容，只看新模型当前实际要发的内容。
	assert.equal(used(), whole());
	assert.ok(used() >= reported, `用量 ${used()}，上次报告 ${reported}（按旧比值折算会是 ${Math.round(whole() / 2)}）`);

	// 报告是估算的十倍也不因倍率丢弃正确的覆盖依据。
	const second = new FakeModel();
	const other = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: second });
	const otherHuman = other.members.createHuman('张三');
	const otherHost = addAi(other, '沈安');
	const otherContext = (other.runs as unknown as { context: ContextBuilder }).context;
	const otherOptimizer = (other.runs as unknown as { optimizer: Optimizer }).optimizer;
	second.script = (_, _index, request) => ({
		output: [say('好')],
		usage: { inputTokens: (estimateTokens(request.input) + estimateTokens(request.tools)) * 10, cachedTokens: 0, outputTokens: 5 },
	});
	other.runs.start();
	other.messages.send(otherHuman.memberId, { kind: 'direct', memberId: otherHost.memberId }, '一');
	await other.runs.idle();
	other.db.run('UPDATE member_states SET optimized_at = ? WHERE member_id = ?', Date.now(), otherHost.memberId);
	const otherMember = other.members.require(otherHost.memberId);
	const otherWhole = otherOptimizer.estimate(otherMember, otherContext.prefix(otherMember));
	assert.equal(other.runs.contextUsage(otherHost.memberId).usedTokens, (otherWhole - estimateTokens([say('好')])) * 10 + 5);
	await other.close();
	await runtime.close();
});

test('重启后删改已覆盖的说明则重新估算，预览恢复和新增说明各计一次', async t => {
	let runtime: Runtime;
	t.after(() => runtime.close());
	const directory = temporaryDirectory(t);
	const model = new FakeModel();
	const inputTokens = 5_000;
	const secrets = Secrets.temporary();
	model.script = () => ({ output: [], usage: { inputTokens, cachedTokens: 0, outputTokens: 0 } });
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), {
		...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testModels(), modelClient: model, secrets,
	});
	runtime = open();
	const { memberId } = addAi(runtime, '沈安', { tools: [], timeAwareness: false });
	const send = async (text: string) => {
		runtime.timeline.appendUserInput(memberId, { text });
		await runtime.runs.idle();
	};
	runtime.runs.start();
	await send('建立开头');
	runtime.memberFolders.update(memberId, { definition: { tools: ['shell'], timeAwareness: false } });
	await send('接收工具说明');
	const toolNotice = runtime.timeline.all(memberId).find(item => item.kind === 'change_notice')!;
	assert.ok(toolNotice.itemId > 0);
	await runtime.close();
	runtime = open();
	const { snapshots } = runtime.runs as unknown as { snapshots: ContextSnapshots };
	const member = () => runtime.members.requireAi(memberId);
	runtime.timeline.setContextState(memberId, [toolNotice.itemId], 'pruned', null);
	runtime.memberFolders.update(memberId, { definition: { tools: ['shell'], timeAwareness: true } });
	runtime.timeline.appendUserInput(memberId, { text: '本次新增输入' });
	const before = runtime.timeline.all(memberId);
	const numbering = runtime.timeline.nextContentNumber(memberId);
	const saved = runtime.db.get('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId);
	const preview = await runtime.runs.contextPreview(memberId);
	assert.equal(preview.calibrationBasis, 'estimate');
	const appended = preview.items.slice(-6);
	assert.deepEqual(appended.map(item => item.kind), ['number', 'user_input', 'number', 'change_notice', 'number', 'change_notice']);
	assert.match(JSON.stringify(appended[3]!.value), /Available tool:\\n- shell: /);
	assert.match(JSON.stringify(appended[5]!.value), /Time awareness enabled/);
	// 原来已见的工具说明被剪掉，不能用已知整包实报做减法。
	const expected = preview.totalTokens;
	for (let i = 0; i < 2; i++) {
		const repeated = await runtime.runs.contextPreview(memberId);
		assert.deepEqual(repeated.items, preview.items);
		assert.equal(repeated.calibratedTokens, expected);
		assert.equal(runtime.runs.contextUsage(memberId).usedTokens, expected);
		assert.deepEqual(runtime.timeline.all(memberId), before);
		assert.equal(runtime.timeline.nextContentNumber(memberId), numbering);
		assert.deepEqual(runtime.db.get('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId), saved);
	}
	assert.equal(model.requests.length, 2);
	snapshots.prepare(member());
	snapshots.prepare(member());
	const prepared = await runtime.runs.contextPreview(memberId);
	assert.deepEqual(prepared.items, preview.items);
	assert.equal(prepared.calibratedTokens, expected);
	assert.equal(runtime.runs.contextUsage(memberId).usedTokens, expected);
	assert.equal(runtime.timeline.nextContentNumber(memberId), numbering + 2);
	const added = runtime.timeline.all(memberId).slice(before.length);
	assert.deepEqual(added.map(item => [item.kind, item.contentNumber]), [['change_notice', numbering], ['change_notice', numbering + 1]]);
	runtime.runs.start();
	await runtime.runs.idle();
	assert.equal(model.requests.length, 3);
	assert.deepEqual(model.requests[2]!.input, preview.items.map(item => item.value));
});

test('按库里的记录算：只认当前模型做的请求，报告 0 的不当基数', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }, { model: 'other', contextWindow: 1_000_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	const whole = () => optimizer.estimate(member(), context.prefix(member()));
	model.script = () => ({ output: [], usage: { inputTokens: 5000 } });
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();
	runtime.runs.pause(host.memberId);

	/** 把库里的回复请求改成指定的 provider、model 和报告的输入，再丢掉内存锚点（模拟重启）。 */
	const rewrite = (provider: string, name: string, inputTokens: number | string) => {
		runtime.db.run(`UPDATE model_requests SET provider = ?, model = ?, input_tokens = ? WHERE kind = 'response'`, provider, name, inputTokens);
		optimizer.forget(host.memberId);
		runtime.db.run('UPDATE member_states SET optimized_at = 0 WHERE member_id = ?', host.memberId);
	};
	const basis = async () => (await runtime.runs.contextPreview(host.memberId)).calibrationBasis;
	const used = () => runtime.runs.contextUsage(host.memberId).usedTokens;

	// 当前模型做的、报告了输入：按记录算。这条请求之后没有新增单元（空回复记为 unreturned），所以正好是它报告的数字。
	rewrite('test', 'fake', 5000);
	const seen = runtime.db.get<{ seen: number }>("SELECT seen_through_item_id AS seen FROM model_requests WHERE kind = 'response' ORDER BY request_id DESC LIMIT 1")!.seen;
	assert.equal(context.unitInfos(host.memberId).filter(unit => unit.itemIds.some(itemId => itemId > seen)).length, 0, '这次请求之后不该有新增的单元');
	assert.equal(await basis(), 'record');
	assert.equal(used(), 5000);

	// 别的模型做的：基数来自另一种计数方式，不能拿来当已知长度（偏低会漏掉该压缩的时机），回到全部估算。
	rewrite('test', 'other', 5000);
	assert.equal(await basis(), 'estimate');
	assert.equal(used(), whole());

	// 供应商不同、模型名相同：同样不是当前模型做的。
	rewrite('other-provider', 'fake', 5000);
	assert.equal(await basis(), 'estimate');

	// 换回当前模型，但那次请求报告的是 0（有些网关在流式或出错路径上报 0）：基数成了 0，用量只剩新增的估算。
	rewrite('test', 'fake', 0);
	assert.equal(await basis(), 'estimate');
	assert.equal(used(), whole());

	// input_tokens 被手改成文本：SQLite 里 'abc' > 0 为真，WHERE 里要按存储类型筛掉，读出来再确认是数字。
	rewrite('test', 'fake', 'abc');
	assert.equal(await basis(), 'estimate');
	assert.equal(used(), whole());

	// 证据本身损坏不能回头挑选更早的模型记录。
	rewrite('test', 'fake', 5000);
	runtime.db.run("UPDATE member_states SET input_anchor_json = '{' WHERE member_id = ?", host.memberId);
	assert.equal(await basis(), 'estimate');
	assert.equal(used(), whole());
	await runtime.close();
});

test('压缩之后、重启之前没有新的请求：保留原普通请求的覆盖关系，不回到全部估算（否则会误判成到了七成、反复压缩）', async t => {
	const model = new FakeModel();
	// 窗口 700k：七成是 490k，八成是 560k。整份估算（约 54 万）落在两者之间：超过七成会被判成要压缩，
	// 锚点和完整输出可以证明时，整理无需按原始粗估提前分段。
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 700_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	const used = () => runtime.runs.contextUsage(host.memberId).usedTokens;
	/** 上游只按不含思考的内容计数（实测 minimax-m4 的行为）：思考占一大块时，估算明显高于它报告的实际。 */
	const counted = (input: readonly object[], tools: readonly object[]) =>
		estimateTokens([...input, ...tools].filter(item => (item as Record<string, unknown>)['type'] !== 'reasoning'));
	/** 一大段思考：约 45 万 token 的估算，上游不计。 */
	const bigThink = (id: string): IModelOutputItem => ({ type: 'reasoning', id, summary: [{ type: 'summary_text', text: '想'.repeat(600_000) }] });
	model.script = (_, _index, request) => ({
		output: isCompaction(request) ? proposal([{ op: 'prune', ids: [1, 2, 3, 4, 5] }]) : [bigThink('rs_1'), say('好')],
		usage: { inputTokens: counted(request.input, request.tools), cachedTokens: 0, outputTokens: 5 },
	});
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	// 60 条长消息：约 9 万 token 的估算，够手动压缩的历史门槛。
	for (let index = 0; index < 60; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();

	// 压缩之后还没有新的回复请求：库里的回复请求都结束在压缩之前。清掉锚点模拟运行时重启。
	optimizer.forget(host.memberId);
	const whole = optimizer.estimate(member(), context.prefix(member()));
	const scaled = used();
	// 删改后保留的输入按内容估算；最新完整输出用输出实报替代，不累计粗估。
	assert.ok(scaled < whole * 0.4, `折算后 ${scaled} 应当明显低于全部估算 ${whole}`);
	assert.ok(scaled >= optimizer.fixedTokens(member(), context.prefix(member())), `不低于去掉思考的估算：${scaled}`);
	// 关键：不会误判成到了七成。全部估算超过七成（700k × 0.7 = 490k），折算后远低于它。
	assert.ok(whole > 490_000, `全部估算应当超过七成：${whole}`);
	assert.ok(scaled < 490_000, `折算后应当低于七成：${scaled}`);
	assert.equal(runtime.runs['shouldOptimizeAfterRun'](host.memberId), false);

	// 下一次请求完成之后有了新的锚点，回到按锚点校准。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '再来一句');
	await runtime.runs.idle();
	assert.equal((await runtime.runs.contextPreview(host.memberId)).calibrationBasis, 'anchor');
	assert.ok(used() < whole * 0.4);
	await runtime.close();
});

test('压缩之后换了模型：不拿旧模型的比值折算，回到全部估算', async t => {
	const model = new FakeModel();
	// 窗口 700k：整份估算落在七成和八成之间，压缩不走分段。
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 700_000 }, { model: 'other', contextWindow: 700_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	/** 上游只按不含思考的内容计数（实测 minimax-m4 的行为）。 */
	const counted = (input: readonly object[], tools: readonly object[]) =>
		estimateTokens([...input, ...tools].filter(item => (item as Record<string, unknown>)['type'] !== 'reasoning'));
	const bigThink = (id: string): IModelOutputItem => ({ type: 'reasoning', id, summary: [{ type: 'summary_text', text: '想'.repeat(600_000) }] });
	model.script = (_, _index, request) => ({
		output: isCompaction(request) ? proposal([{ op: 'prune', ids: [1, 2, 3, 4, 5] }]) : [bigThink('rs_1'), say('好')],
		usage: { inputTokens: counted(request.input, request.tools), cachedTokens: 0, outputTokens: 5 },
	});
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 60; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();

	// 同一模型可以核验完整输出（上一条用例验证过）；换模型后不再使用原模型的输出实报。
	optimizer.forget(host.memberId);
	assert.equal((await runtime.runs.contextPreview(host.memberId)).calibrationBasis, 'scaled');
	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'other' } } });
	const preview = await runtime.runs.contextPreview(host.memberId);
	assert.equal(preview.calibrationBasis, 'estimate');
	assert.equal(preview.calibratedTokens, preview.totalTokens);
	assert.equal(runtime.runs.contextUsage(host.memberId).usedTokens, optimizer.estimate(member(), context.prefix(member())));
	await runtime.close();
});

test('大思考随完整输出回放只算一次；生成只报 5 不证明 450K 新回放能装入 200K，手动整理只带安全前段', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model, recentRatio: 0 });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	model.script = (_, _index, request) => isCompaction(request) ? {
		output: proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]), usage: { inputTokens: 98_000 },
	} : { output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: '想'.repeat(600_000) }] }, say('好')],
		usage: { inputTokens: 95_000, outputTokens: 5 } };
	runtime.runs.start();
	runtime.runs.pause(memberId);
	for (let i = 0; i < 54; i++) runtime.timeline.appendUserInput(memberId, { text: '讨论'.repeat(1000) });
	runtime.runs.resume(memberId);
	await runtime.runs.idle();
	assert.equal(model.requests.length, 1);
	assert.equal(runtime.runs.contextUsage(memberId).usedTokens, 95_005);
	runtime.runs.optimize(memberId);
	await runtime.runs.idle();
	const record = runtime.timeline.all(memberId).find(item => item.kind === 'optimization')!.optimization;
	assert.equal(record.status, 'completed');
	assert.ok(record.estimate.before > 500_000);
	assert.equal(record.contextUsage?.before.estimatedTokens, 95_005);
	assert.ok(record.contextUsage!.before.budgetTokens! > 500_000);
	assert.ok(record.partialTokens && record.partialTokens <= 160_000);
	assert.equal(record.partialTokens, estimateTokens(model.requests[1]!.input) + estimateTokens(model.requests[1]!.tools));
	assert.ok(!model.requests[1]!.input.some(item => 'type' in item && item.type === 'reasoning'));
	assert.equal((await runtime.runs.contextPreview(memberId)).items.filter(i => i.kind === 'thinking').length, 1);
});

test('不论有没有 partialTokens，旧整理记录不校准对话', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	model.script = () => [say('好')];
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();
	runtime.runs.pause(host.memberId);

	/** 写一条压缩记录：inputTokens 固定，partialTokens 给不给决定用哪个分母；压缩时间记在最后一条回复请求之后。 */
	const write = (partialTokens: number | undefined) => {
		const runId = runtime.db.get<{ id: number }>('SELECT MAX(run_id) AS id FROM runs')!.id;
		runtime.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, input_tokens, started_at, ended_at) VALUES (?, 'optimization', 'test', 'fake', 0, 'completed', 40_000, 1, 2)`, runId);
		const requestId = runtime.db.get<{ id: number }>('SELECT MAX(request_id) AS id FROM model_requests')!.id;
		runtime.timeline.appendOptimization(host.memberId, {
			trigger: 'manual', status: 'completed', error: null, startedAt: 1, endedAt: 2,
			estimate: { before: 100_000, after: 90_000 },
			requests: [{ requestId, reasoning: '', output: '{}', problems: [], retries: [], inputTokens: 150_000, cachedTokens: 0, outputTokens: 1 }],
			...(partialTokens === undefined ? {} : { partialTokens }),
		});
		runtime.db.run('UPDATE member_states SET optimized_at = ? WHERE member_id = ?', Date.now() + 1000, host.memberId);
		optimizer.forget(host.memberId);
	};
	const clear = () => runtime.db.run("DELETE FROM timeline_items WHERE member_id = ? AND kind = 'optimization'", host.memberId);
	const whole = optimizer.estimate(member(), context.prefix(member()));
	for (const partial of [undefined, 60_000]) {
		clear();
		write(partial);
		assert.equal((await runtime.runs.contextPreview(host.memberId)).calibrationBasis, 'estimate');
		assert.equal(runtime.runs.contextUsage(host.memberId).usedTokens, whole);
	}
	await runtime.close();
});

test('压缩记录是坏数据时不抛：非法 JSON、形状不对的合法 JSON 都跳过，用量照常算', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	model.script = () => [say('好')];
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();
	runtime.runs.pause(host.memberId);

	/** 直接写一行 optimization 条目：payload 原样写进库里。 */
	const writeRaw = (payload: string) => {
		runtime.db.run(
			`INSERT INTO timeline_items (member_id, content_number, kind, payload_json, wakes, context_state, created_at) VALUES (?, (SELECT COALESCE(MAX(content_number), 0) + 1 FROM timeline_items WHERE member_id = ?), 'optimization', ?, 0, 'visible', ?)`,
			host.memberId, host.memberId, payload, Date.now(),
		);
		runtime.db.run('UPDATE member_states SET optimized_at = ? WHERE member_id = ?', Date.now() + 1000, host.memberId);
		optimizer.forget(host.memberId);
	};
	const whole = () => optimizer.estimate(member(), context.prefix(member()));
	const clear = () => runtime.db.run("DELETE FROM timeline_items WHERE member_id = ? AND kind = 'optimization'", host.memberId);

	// 非法 JSON：SQL 里的 json_extract 遇到它会直接报错（不是返回 NULL），查询必须先过 json_valid。
	// 迁移来的库里有这种行（migration.test.ts 造过），不能让整个成员的用量查询都抛。
	for (const payload of [
		'{"status":',
		'{"status":"completed","estimate":{"before":100000},"requests":[{"requestId":1,"inputTokens":40000}]',
		'',
	]) {
		clear();
		writeRaw(payload);
		assert.equal(runtime.runs.contextUsage(host.memberId).usedTokens, whole(), `非法 JSON 不该影响用量：${payload.slice(0, 30)}`);
		assert.equal((await runtime.runs.contextPreview(host.memberId)).calibrationBasis, 'estimate');
	}

	// 合法 JSON 但形状不对：requests 不是数组、数组里是 null、estimate 不是对象、before 不是数字。
	for (const payload of [
		'{"status":"completed","estimate":{"before":100000},"requests":{}}',
		'{"status":"completed","estimate":{"before":100000},"requests":[null]}',
		'{"status":"completed","estimate":"x","requests":[{"requestId":1,"inputTokens":40000}]}',
		'{"status":"completed","estimate":{"before":"x"},"requests":[{"requestId":1,"inputTokens":40000}]}',
		'null',
		'"x"',
	]) {
		clear();
		writeRaw(payload);
		assert.equal(runtime.runs.contextUsage(host.memberId).usedTokens, whole(), `形状不对不该影响用量：${payload.slice(0, 40)}`);
		assert.equal((await runtime.runs.contextPreview(host.memberId)).calibrationBasis, 'estimate');
	}
	await runtime.close();
});

test('按形状取用量和拼一遍上下文结果一致；缓存只读新增的单元，离上下文的单元不留着；换模型后重算', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }, { model: 'other', contextWindow: 1_000_000 }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { directMessage: 'all' });
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = () => runtime.members.require(host.memberId);
	/** 缓存里的单元和拼好的单元一一对应：顺序、种类、编号、条目、各项估算都一样。 */
	const sameAsBuilt = () => {
		const units = context.units(host.memberId);
		const infos = context.unitInfos(host.memberId);
		assert.equal(infos.length, units.length);
		for (const [index, info] of infos.entries()) {
			const unit = units[index]!;
			assert.deepEqual([info.kind, info.number, info.requestId, info.itemIds], [unit.kind, unit.number, unit.requestId, unit.itemIds]);
			assert.deepEqual(info.tokens, unit.tokens);
		}
		// 用量总数一样：缓存里的估算合计等于整体估算。
		const whole = optimizer.estimate(member(), context.prefix(member()));
		const cached = infos.reduce((sum, info) => sum + info.tokens.other + info.tokens.thinking, 0) + optimizer.fixedTokens(member(), context.prefix(member()));
		assert.equal(cached, whole);
		return units;
	};
	/** 读内容的次数：缓存里没有的单元才读。 */
	let readCount = 0;
	const original = context['readUnits'].bind(context);
	context['readUnits'] = (...args: Parameters<typeof original>) => { readCount += args[1].length; return original(...args); };
	const clearCache = () => context['unitCaches'].delete(host.memberId);
	const cacheSize = () => context['unitCaches'].get(host.memberId)?.units.size ?? 0;

	model.script = (_, index) => index === 0 ? [think('rs_1'), sendCall('c1', human, '好')] : [say('好')];
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();

	// 冷缓存读全部，之后一条都不读。
	clearCache();
	readCount = 0;
	const cold = context.unitInfos(host.memberId);
	assert.equal(readCount, cold.length);
	readCount = 0;
	assert.equal(context.unitInfos(host.memberId).length, cold.length);
	assert.equal(readCount, 0);
	sameAsBuilt();

	// 新增一条收到的内容：只读这一条。暂停着发：不然这条消息唤醒成员，运行时自己开始运行、算一次用量，新单元已经进了缓存。
	runtime.runs.pause(host.memberId);
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '再来一句');
	readCount = 0;
	context.unitInfos(host.memberId);
	assert.equal(readCount, 1);
	sameAsBuilt();

	// 删掉最早的一条：离上下文的单元不留在缓存里，缓存和上下文一样大。
	const units = context.units(host.memberId);
	runtime.timeline.setContextState(host.memberId, units[0]!.itemIds, 'pruned', null);
	context.unitInfos(host.memberId);
	assert.equal(cacheSize(), context.units(host.memberId).length);
	sameAsBuilt();

	// 换了模型：别的模型的思考按另一种方式带回，估算变了，缓存整体重算。
	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'other' } } });
	readCount = 0;
	context.unitInfos(host.memberId);
	assert.equal(readCount, context.units(host.memberId).length);
	sameAsBuilt();
	await runtime.close();
});

test('完整组装只读一次可见时间线，复用已验证的计量；同 ID 等长改写也要撤销覆盖', async t => {
	const model = new FakeModel();
	model.script = () => ({ output: [say('回复')], usage: { inputTokens: 9000, outputTokens: 12 } });
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const { timeline, runs } = runtime;
	const { context, optimizer, snapshots } = runs as unknown as { context: ContextBuilder; optimizer: Optimizer; snapshots: ContextSnapshots };
	const first = timeline.appendUserInput(memberId, { text: '甲' });
	runs.start();
	await runs.idle();
	assert.equal(model.requests.length, 1);
	runs.pause(memberId);
	const member = runtime.members.requireAi(memberId);
	const snapshot = snapshots.current(member);
	const measure = (built: ReturnType<ContextBuilder['build']>) => optimizer.measured(member, snapshot.prefix, built.units, snapshot.tools);
	context.forget(memberId);
	const read = t.mock.method(timeline, 'inContext');
	const shape = t.mock.method(timeline, 'inContextShape');
	const fetch = t.mock.method(timeline, 'getMany');
	const usable = t.mock.method(timeline, 'usableKinds');
	const cold = context.build(memberId);
	assert.equal(read.mock.callCount(), 1);
	for (const method of [shape, fetch, usable]) assert.equal(method.mock.callCount(), 0);
	const warm = context.build(memberId);
	assert.equal(warm.units.length, 2);
	for (const [index, unit] of warm.units.entries()) {
		assert.equal(unit.tokens, cold.units[index]!.tokens);
		assert.notEqual(unit.input, cold.units[index]!.input);
	}
	assert.equal(measure(warm).reason, 'append');
	assert.deepEqual(measure(warm), measure(cold));
	runtime.db.run('UPDATE timeline_items SET payload_json = ? WHERE item_id = ?', JSON.stringify({ text: '乙' }), first.itemId);
	const changed = context.build(memberId);
	assert.notEqual(changed.units[0]!.tokens.digest, warm.units[0]!.tokens.digest);
	assert.equal(changed.units[1]!.tokens, warm.units[1]!.tokens);
	assert.equal(measure(changed).reason, 'unverified');
	context.forget(memberId);
	const rebuilt = context.build(memberId);
	assert.deepEqual(changed, rebuilt);
	assert.deepEqual(measure(changed), measure(rebuilt));
});

test('整组核对只查原生密文，轻量缓存能识别用量修订，不保存逐项数组', t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const { context } = runtime.runs as unknown as { context: ContextBuilder };
	const { db, timeline } = runtime;
	const run = db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 0)", memberId).lastId;
	const append = (output: IModelOutputItem[], model = 'fake') => {
		const request = db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at, output_tokens)
			VALUES (?, 'response', 'test', ?, 0, 'completed', 0, 100)`, run, model).lastId;
		timeline.appendModelOutputs(memberId, request, output);
		return request;
	};
	const call = sendCall('call', { memberId, name: '沈安' }, '测试');
	const plain = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'abcd' }] };
	append([say('好')]);
	append([call]);
	append([plain, say('好')]);
	append([think('mixed'), plain, say('好')]);
	const reports = t.mock.method(context as unknown as { reports(ids: number[]): unknown[] }, 'reports');
	context.build(memberId);
	context.unitInfos(memberId);
	assert.equal(reports.mock.callCount(), 0);
	const local = append([think('native'), say('好')]);
	const foreign = append([think('other'), say('好')], 'other');
	const built = context.build(memberId);
	assert.deepEqual(reports.mock.calls[0]!.arguments[0], [local, foreign]);
	assert.ok(built.units.every(unit => !('items' in unit.tokens)));
	const amount = () => context.unitInfos(memberId).find(unit => unit.requestId === local)!.tokens.thinking;
	assert.equal(amount(), 95);
	assert.deepEqual(reports.mock.calls[1]!.arguments[0], [local]);
	db.run('UPDATE model_requests SET reasoning_tokens = 0 WHERE request_id = ?', local);
	assert.equal(amount(), 0);
	db.run('UPDATE model_requests SET reasoning_tokens = 64 WHERE request_id = ?', local);
	assert.equal(amount(), 64);
	assert.equal(context.build(memberId).units.find(unit => unit.requestId === local)!.tokens.thinking, 64);
});

test('工具结果到达、组内替换、坏输出或回滚不得套用旧单元', t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: new FakeModel() });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const { context } = runtime.runs as unknown as { context: ContextBuilder };
	const { db, timeline } = runtime;
	const run = db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 0)", memberId).lastId;
	const request = db.run(
		"INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'running', 0)", run,
	).lastId;
	const ids = timeline.appendModelOutputs(memberId, request, [think('a'), say('短'), say('长'.repeat(100)), sendCall('x', { memberId, name: '沈安' }, '测试')]);
	const build = () => context.build(memberId).units;
	const pending = build()[0]!;
	assert.equal((pending.input.at(-1) as { output: string }).output, TOOL_NO_RESULT);
	timeline.appendToolResult(memberId, request, { name: 'send_message', callId: 'x', output: '成功', isError: false });
	const completed = build()[0]!;
	assert.notEqual(completed.tokens.digest, pending.tokens.digest);
	assert.deepEqual(completed.tokens.output, pending.tokens.output);
	assert.equal(build()[0]!.tokens, completed.tokens);
	timeline.setContextState(memberId, [ids[1]!], 'pruned', null);
	const before = build()[0]!;
	db.run("UPDATE timeline_items SET context_state = 'visible' WHERE item_id = ?", ids[1]!);
	timeline.setContextState(memberId, [ids[2]!], 'pruned', null);
	const after = context.unitInfos(memberId)[0]!;
	assert.equal(after.itemIds.length, before.itemIds.length);
	assert.equal(after.itemIds.at(-1), before.itemIds.at(-1));
	assert.ok(after.tokens.other < before.tokens.other);
	assert.equal(build()[0]!.tokens, after.tokens);
	assert.throws(() => db.transaction(() => {
		timeline.appendUserInput(memberId, { text: '不应发布' });
		assert.equal(build().length, 2);
		throw new Error('回滚');
	}), /回滚/);
	assert.equal(build()[0]!.tokens, after.tokens);
	db.run('UPDATE timeline_items SET payload_json = ? WHERE item_id = ?', '{"type":42}', ids[3]!);
	const damaged = build();
	assert.ok(damaged.some(u => u.kind === 'incoming' && u.items[0].kind === 'change_notice'));
	assert.ok(!damaged.flatMap(u => u.input).some(item => 'type' in item && item.type === 'function_call_output'));
	context.forget(memberId);
	assert.deepEqual(damaged, build());
});

test('形状不对的输出和工具结果降级成「不可读」的说明，按收到的内容进上下文，不从上下文里悄悄消失', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	const { context } = runtime.runs as unknown as { context: ContextBuilder };
	const memberId = host.memberId;
	// 直接写一行合法的 JSON、形状不对的输出：运行时认不出它，读出来降级成一条变动说明。工具结果缺 output，同样降级。
	runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, 'response', 'completed', 1, 2)`, memberId);
	const runId = runtime.db.get<{ id: number }>('SELECT MAX(run_id) AS id FROM runs')!.id;
	runtime.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at, ended_at) VALUES (?, 'response', 'p', 'm', 0, 'completed', 1, 2)`, runId);
	const requestId = runtime.db.get<{ id: number }>('SELECT MAX(request_id) AS id FROM model_requests')!.id;
	runtime.db.transaction(() => {
		runtime.db.run(`INSERT INTO timeline_items (member_id, content_number, kind, request_id, payload_json, wakes, context_state, created_at) VALUES (?, 1, 'model_output', ?, ?, 0, 'visible', 1)`,
			memberId, requestId, JSON.stringify({ type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' }));
		runtime.db.run(`INSERT INTO timeline_items (member_id, content_number, kind, request_id, payload_json, wakes, context_state, created_at) VALUES (?, 2, 'model_output', ?, ?, 0, 'visible', 2)`,
			memberId, requestId, JSON.stringify({ ok: true }));
		runtime.db.run(`INSERT INTO timeline_items (member_id, content_number, kind, request_id, payload_json, wakes, context_state, created_at) VALUES (?, 3, 'tool_result', ?, ?, 0, 'visible', 3)`,
			memberId, requestId, JSON.stringify({ callId: 'c1', name: 'shell' }));
	});
	// 好的那条和调用成对（结果降级了，补一条「没有结果」）；两条降级的各自作为收到的内容进上下文，带着编号和「不可读」的说明。
	const shapes = () => context.unitInfos(memberId).map(info => `${info.kind}/${info.number}/${info.itemIds.join(',')}`);
	assert.deepEqual(shapes(), ['request/1/1', 'incoming/2/2', 'incoming/3/3']);
	// 判断结果记下来了：再取一次一条都不重查，结论不变。
	const usable = context['unitCaches'].get(memberId)!.usable;
	assert.deepEqual([...usable.entries()].sort(([left], [right]) => left - right), [[1, true], [2, false], [3, false]]);
	const original = runtime.timeline.usableKinds.bind(runtime.timeline);
	let checked = 0;
	runtime.timeline.usableKinds = (...args: Parameters<typeof original>) => { checked += args[1].length; return original(...args); };
	assert.deepEqual(shapes(), ['request/1/1', 'incoming/2/2', 'incoming/3/3']);
	assert.equal(checked, 0);
	// 查过的只留还在上下文里的：条目被删掉后不留着。
	runtime.timeline.setContextState(memberId, [1], 'pruned', null);
	context.unitInfos(memberId);
	assert.deepEqual([...context['unitCaches'].get(memberId)!.usable.keys()], [2, 3]);
	const texts = context.units(memberId).flatMap(unit => unit.input.flatMap(item => (item as { content?: { text?: string }[] }).content?.map(part => part.text ?? '') ?? []));
	assert.equal(texts.filter(text => text.includes('[unreadable history]')).length, 2);
	// 按形状取的和拼好的结果一致。
	const units = context.units(memberId);
	context.unitInfos(memberId).forEach((info, index) => assert.deepEqual(info.tokens, units[index]!.tokens));
	await runtime.close();
});

test('上下文用量的分类：收到的内容连同它的编号消息一起算进「收到的内容」，编号消息不再被漏掉', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 1_000_000 }]), modelClient: model });
	const host = addAi(runtime, '沈安');
	// 不报告用量：用量的总数全部按估算算，各类的估算基本不缩放（差在个位数），可以直接比。
	model.script = () => [say('好')];
	runtime.runs.start();
	for (const text of ['第一条', '第二条', '第三条']) runtime.timeline.appendUserInput(host.memberId, { text });
	await runtime.runs.idle();

	const context = (runtime.runs as unknown as { context: ContextBuilder }).context;
	const units = context.units(host.memberId);
	const incoming = units.filter(unit => unit.kind === 'incoming');
	assert.equal(incoming.length, 3);
	// 每条收到的内容是「编号消息 + 正文」两条；编号消息计入这一类。
	const withNumbers = estimateTokens(incoming.flatMap(unit => unit.input));
	const withoutNumbers = estimateTokens(incoming.flatMap(unit => unit.input.slice(1)));
	assert.ok(withNumbers > withoutNumbers + 3 * 5, `编号消息应当有可观的估算：${withoutNumbers} → ${withNumbers}`);
	const { categories, usedTokens } = runtime.runs.contextUsage(host.memberId);
	assert.ok(Math.abs(categories.incoming - withNumbers) <= 7, `收到的内容 ${categories.incoming}，估算 ${withNumbers}（总数 ${usedTokens}）`);
	await runtime.close();
});

test('压缩时模型调用了工具：不合规说明写明工具名，第二次请求带回调用和「未执行」的说明并重申禁止工具，第二次给出合法方案就执行', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	// 第一次压缩模型调了工具（还带思考和一段说明文字），第二次才给出合法方案。
	const firstAnswer = [think('rs_1'), say('我先看看上下文'), sendCall('c1', human, '订好了')];
	model.script = (_, index, request) => {
		if (isCompaction(request)) return model.requests.filter(isCompaction).length === 1 ? firstAnswer : proposal([{ op: 'prune', ids: [1] }]);
		// 第二次回复报告的输入到了七成：运行结束时马上压缩，最近看过的一组不能处理。
		return { output: [say(ORDER_REPLY)], usage: { inputTokens: index === 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	for (const text of [LONG_ORDER, '订好了吗']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}

	const [first, second] = model.requests.filter(isCompaction);
	assert.equal(model.requests.filter(isCompaction).length, 2);
	assert.equal(taskOf(second!), taskOf(first!));
	assert.deepEqual(second!.tools, first!.tools);
	assert.equal(second!.toolChoice, undefined);
	// 第一次的方案里有工具调用：整份不执行，报的是工具调用那条，写明工具名。
	const record = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	assert.deepEqual(record.optimization.requests[0]!.problems, ['The output called tools (send_message); no tool may be called in this task']);
	// 第二次请求：思考、文字和工具调用一起带回，每个调用后面一条「未执行」的说明，最后是禁止工具的运行时指令。
	assert.deepEqual(second!.input.slice(first!.input.length), [
		{ type: 'reasoning', summary: [], encrypted_content: '加密的rs_1' },
		...firstAnswer.slice(1),
		{ type: 'function_call_output', call_id: 'c1', output: 'No tool may be called in this compaction task, so nothing was run.' },
		{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: `${RETRY_HEAD}\n- The output called tools (send_message); no tool may be called in this task\n\n${RETRY_TAIL}` }] },
	]);
	// 第二次合法：执行了删除。工具没有真的执行，也没有进时间线。
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => `${item.kind}/${item.contextState}`), [
		'message/pruned', 'model_output/pruned', 'message/visible', 'model_output/visible', 'optimization/visible', 'pruning/visible',
	]);
	assert.equal(runtime.timeline.all(host.memberId).some(item => item.kind === 'tool_result'), false);
	await runtime.close();
});

test('压缩时模型调用了工具，第二次仍然调用：整轮失败，上下文不动，记下两次的原因', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const call = [sendCall('c1', human, '订好了')];
	model.script = (_, index, request) => {
		if (isCompaction(request)) return call;
		return { output: [say(ORDER_REPLY)], usage: { inputTokens: index === 1 ? 75_000 : 1_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	for (const text of [LONG_ORDER, '订好了吗']) {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	}

	const record = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	assert.equal(record.optimization.status, 'failed');
	assert.deepEqual(record.optimization.requests.map(request => request.problems), [
		['The output called tools (send_message); no tool may be called in this task'],
		['The output called tools (send_message); no tool may be called in this task'],
	]);
	// 上下文没有被压缩：没有摘要，也没有删除记录。
	assert.deepEqual(runtime.timeline.all(host.memberId).map(item => `${item.kind}/${item.contextState}`), [
		'message/visible', 'model_output/visible', 'message/visible', 'model_output/visible', 'optimization/visible',
	]);
	await runtime.close();
});

/**
 * 缓存过期前整理的测试环境：计时用的时钟由测试拨，成员跑完一轮后上下文约 10 万 token（阈值最低 8 万），
 * 最近的约 5% 以外都能整理；压缩请求给出合规的方案。默认设置：开着，阈值 8 万，空闲 55 分钟。
 */
async function idleSetup(t: TestContext, definition: IMemberDefinition = {}) {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model, now: () => now });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 }, ...definition });
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]) : [];
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 66; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	const advance = (ms: number) => { now += ms; };
	/** 像每分钟的那次检查一样看一眼，然后等整理结束。 */
	const check = async () => {
		runtime.runs.checkIdleCompaction();
		await runtime.runs.idle();
	};
	const optimizations = () => model.requests.filter(isCompaction).length;
	const status = () => runtime.runs.idleCompaction(host.memberId);
	const runs = () => runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`);
	return { runtime, human, host, model, advance, check, optimizations, status, runs, now: () => now };
}

test('缓存过期前整理：停止运行满 K 分钟、输入到了阈值就整理一次；K 之内不整理；整理之后不再整理，也不唤醒成员', async t => {
	const { runtime, host, advance, check, optimizations, status, runs, now } = await idleSetup(t);
	assert.deepEqual(runs(), ['response/completed/1']);
	assert.deepEqual(status(), { enabled: true, tokens: 80_000, idleMinutes: 55, chance: true, idleSince: now(), outcome: null });

	advance(54 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 1);
	// 运行列表按最新在前。
	assert.deepEqual(runs(), ['optimization/completed/1', 'response/completed/1']);
	assert.deepEqual(status(), { enabled: true, tokens: 80_000, idleMinutes: 55, chance: false, idleSince: null, outcome: { kind: 'compacted', status: 'completed', error: null } });
	const record = runtime.timeline.all(host.memberId).find(item => item.kind === 'optimization');
	assert.ok(record?.kind === 'optimization');
	assert.equal(record.optimization.trigger, 'idle');
	// 这次只压一轮，没有循环压到阈值以下：上下文还在阈值以上。
	const used = runtime.runs.contextUsage(host.memberId).usedTokens;
	assert.ok(used >= 80_000 && used < 140_000, `整理后是 ${used}`);

	// 空闲整理自己不带来新的机会：再过多久都不再整理。
	for (let index = 0; index < 3; index++) {
		advance(55 * 60_000);
		await check();
	}
	assert.equal(optimizations(), 1);
	assert.deepEqual(runs(), ['optimization/completed/1', 'response/completed/1']);
	await runtime.close();
});

test('缓存过期前整理：不写空闲时间时默认 25 分钟', async t => {
	const { runtime, host, advance, check, optimizations, status, now } = await idleSetup(t, { idleCompaction: { enabled: false, tokens: 80_000, idleMinutes: 55 } });
	runtime.memberFolders.setIdleCompaction(host.memberId, { enabled: true, tokens: 80_000 });
	assert.deepEqual(status(), { enabled: true, tokens: 80_000, idleMinutes: 25, chance: true, idleSince: now(), outcome: null });
	advance(24 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 1);
	await runtime.close();
});

test('缓存过期前整理：整理出错后不再试；手动压缩之后才有新的机会，空闲时间重新算', async t => {
	const { runtime, host, model, advance, check, optimizations, status, runs } = await idleSetup(t);
	model.script = (_, _index, request) => isCompaction(request) ? [say('不知道')] : [];
	advance(55 * 60_000);
	await check();
	// 两次请求都给不出合规的方案：这次整理出错。
	assert.equal(optimizations(), 2);
	const failed = status().outcome;
	assert.equal(failed?.kind, 'compacted');
	assert.equal(failed?.kind === 'compacted' && failed.status, 'failed');
	assert.deepEqual(runs(), ['optimization/failed/2', 'response/completed/1']);

	// 上下文没变短、还在阈值以上：再过多久都不再试。
	for (let index = 0; index < 3; index++) {
		advance(55 * 60_000);
		await check();
	}
	assert.equal(optimizations(), 2);

	// 手动压缩算一次运行：新的机会，空闲时间从它结束时重新算。
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]) : [];
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();
	assert.deepEqual([status().chance, status().outcome], [true, null]);
	// 手动压缩自己是一次请求：到这里一共 3 次。
	assert.equal(optimizations(), 3);
	advance(54 * 60_000);
	await check();
	assert.equal(optimizations(), 3);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 4);
	assert.deepEqual(runs(), ['optimization/completed/1', 'optimization/completed/1', 'optimization/failed/2', 'response/completed/1']);
	await runtime.close();
});

test('缓存过期前整理：到 K 分钟时没开开关或没到阈值，这次机会就作废；之后打开开关、调低阈值都不整理，成员再运行一次才有', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const advance = (ms: number) => { now += ms; };
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model, now: () => now });
	const human = runtime.members.createHuman('张三');
	const off = addAi(runtime, '沈安');
	const high = addAi(runtime, '陈屿', { idleCompaction: { enabled: true, tokens: 1_000_000, idleMinutes: 55 } });
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]) : [];
	runtime.runs.start();
	for (const member of [off, high]) {
		runtime.runs.pause(member.memberId);
		for (let index = 0; index < 66; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: member.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
		runtime.runs.resume(member.memberId);
		await runtime.runs.idle();
	}
	const optimizations = () => model.requests.filter(isCompaction).length;
	const check = async () => {
		runtime.runs.checkIdleCompaction();
		await runtime.runs.idle();
	};

	advance(55 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	assert.deepEqual(runtime.runs.idleCompaction(off.memberId).outcome, { kind: 'skipped', reason: 'off' });
	assert.deepEqual(runtime.runs.idleCompaction(high.memberId).outcome, { kind: 'skipped', reason: 'below' });

	// 空闲已经超过 K 分钟才打开开关、调低阈值：不会触发。
	runtime.memberFolders.setIdleCompaction(off.memberId, { enabled: true, tokens: 80_000, idleMinutes: 55 });
	runtime.memberFolders.setIdleCompaction(high.memberId, { enabled: true, tokens: 80_000, idleMinutes: 55 });
	for (let index = 0; index < 3; index++) {
		advance(55 * 60_000);
		await check();
	}
	assert.equal(optimizations(), 0);
	assert.equal(runtime.runs.idleCompaction(off.memberId).chance, false);
	assert.equal(runtime.runs.idleCompaction(high.memberId).chance, false);

	// 成员再运行一次：新的机会。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: off.memberId }, '再帮我看看');
	await runtime.runs.idle();
	assert.deepEqual([runtime.runs.idleCompaction(off.memberId).chance, runtime.runs.idleCompaction(high.memberId).chance], [true, false]);
	advance(55 * 60_000);
	await check();
	assert.equal(optimizations(), 1);
	await runtime.close();
});

test('缓存过期前整理：K 之内又开始运行（收到消息、手动压缩），空闲时间重新算', async t => {
	const { runtime, human, host, advance, check, optimizations } = await idleSetup(t);
	advance(30 * 60_000);
	await check();
	assert.equal(optimizations(), 0);

	// 收到消息：又运行了一次，从这次运行结束起重新算。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '还在吗');
	await runtime.runs.idle();
	advance(30 * 60_000);
	await check();
	assert.equal(optimizations(), 0, '从上一次运行结束算起才 30 分钟');
	advance(24 * 60_000);
	await check();
	assert.equal(optimizations(), 0, '54 分钟，还不到');

	// 手动压缩也是一次运行。
	runtime.runs.optimize(host.memberId);
	await runtime.runs.idle();
	assert.equal(optimizations(), 1);
	advance(54 * 60_000);
	await check();
	assert.equal(optimizations(), 1);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 2);
	await runtime.close();
});

test('缓存过期前整理：后台任务在跑不影响计时，从最后一次运行结束起算', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const advance = (ms: number) => { now += ms; };
	let release: (output: string) => void = () => undefined;
	const slow: ITool = {
		name: 'slow', description: '很慢的工具', background: true, taskDelivery: () => 'none',
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		execute: () => new Promise<string>(resolve => release = resolve),
	};
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model, extraTools: [slow], backgroundAfterMs: 10, now: () => now });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 } });
	model.script = (_, index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }])
		: index === 0 ? [{ type: 'function_call', call_id: 'c1', name: 'slow', arguments: '{}' }] : [];
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 66; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	const startedAt = now;
	const optimizations = () => model.requests.filter(isCompaction).length;
	const check = async () => {
		runtime.runs.checkIdleCompaction();
		await runtime.runs.idle();
	};
	const runs = () => runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`);
	assert.deepEqual(runtime.tasks.list(host.memberId, { runningOnly: true }).map(task => task.status), ['running']);

	// 后台任务在跑：计时从运行结束那一刻开始，不等任务。
	assert.equal(runtime.runs.idleCompaction(host.memberId).idleSince, startedAt);
	advance(54 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	assert.equal(runtime.runs.idleCompaction(host.memberId).idleSince, startedAt);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 1, '任务还在跑也到点整理');
	// 第一次运行里工具转后台后还会再请求一次模型才结束，所以是 2 次请求。
	assert.deepEqual(runs(), ['optimization/completed/1', 'response/completed/2']);

	// 任务结束（结果不交给成员）：不重新计时，也不再整理。
	release('慢活的结果');
	await runtime.tasks.idle();
	advance(55 * 60_000);
	await check();
	assert.equal(optimizations(), 1);
	assert.deepEqual(runs(), ['optimization/completed/1', 'response/completed/2']);
	await runtime.close();
});

test('缓存过期前整理：到点整理时后台任务才结束并唤醒成员，成员在整理后的上下文上运行，并重新有机会', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const advance = (ms: number) => { now += ms; };
	let release: (output: string) => void = () => undefined;
	const slow: ITool = {
		name: 'slow', description: '很慢的工具', background: true,
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		execute: () => new Promise<string>(resolve => release = resolve),
	};
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model, extraTools: [slow], backgroundAfterMs: 10, now: () => now });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 } });
	model.script = (_, index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }])
		: index === 0 ? [{ type: 'function_call', call_id: 'c1', name: 'slow', arguments: '{}' }] : [say('收到结果了')];
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 66; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	const optimizations = () => model.requests.filter(isCompaction).length;
	const runs = () => runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`);
	assert.deepEqual(runtime.tasks.list(host.memberId, { runningOnly: true }).map(task => task.status), ['running']);

	advance(55 * 60_000);
	runtime.runs.checkIdleCompaction();
	await runtime.runs.idle();
	assert.equal(optimizations(), 1);
	assert.deepEqual(runs(), ['optimization/completed/1', 'response/completed/2']);

	// 任务结束，唤醒成员：它在整理后的上下文上运行；这次运行带来新的机会，从它结束起重新计时。
	release('慢活的结果');
	await runtime.tasks.idle();
	await runtime.runs.idle();
	assert.deepEqual(runs(), ['response/completed/1', 'optimization/completed/1', 'response/completed/2']);
	assert.equal(optimizations(), 1, '被唤醒的这次运行里没有再整理');
	const status = runtime.runs.idleCompaction(host.memberId);
	assert.deepEqual([status.chance, status.idleSince, status.outcome], [true, now, null]);
	// 被唤醒的那次请求里：整理删掉的 10 条内容不在了，任务结果在（它在整理之后才到，整理没有动它）。
	const optimization = model.requests.find(isCompaction)!;
	const reply = model.requests.filter(request => !isCompaction(request)).at(-1)!;
	const numbers = (request: IModelRequest) => heads(request.input).filter(head => /^\[content \d+\]$/.test(head));
	const pruned = processable(optimization).slice(0, 10).map(number => `[content ${number}]`);
	const kept = numbers(optimization).filter(head => !pruned.includes(head));
	assert.equal(pruned.length, 10);
	assert.deepEqual(numbers(reply).filter(head => pruned.includes(head)), [], '整理删掉的内容不在这次请求里');
	assert.deepEqual(numbers(reply).filter(head => kept.includes(head)), kept, '其余内容都在，顺序不变');
	assert.equal(numbers(reply).length, kept.length + 1, '多出来的一条是整理之后才到的任务结果');
	assert.ok(JSON.stringify(reply.input).includes('慢活的结果'), '任务结果在这次请求里');
	await runtime.close();
});

test('缓存过期前整理：后台任务在整理期间结束并唤醒成员，成员等整理完再运行；结果写明这是最后一次叫醒', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const advance = (ms: number) => { now += ms; };
	let release: (output: string) => void = () => undefined;
	const slow: ITool = {
		name: 'slow', description: '很慢的工具', background: true,
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		execute: () => new Promise<string>(resolve => release = resolve),
	};
	const model = new FakeModel();
	model.script = (_, index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }])
		: index === 0 ? [{ type: 'function_call', call_id: 'c1', name: 'slow', arguments: '{}' }] : [say('收到结果了')];
	// 压缩请求发出后停住，等断言完再放行：任务就在整理进行中结束。
	let reached = () => {};
	const reachedOptimization = new Promise<void>(resolve => { reached = resolve; });
	let resume = () => {};
	const resumed = new Promise<void>(resolve => { resume = resolve; });
	const client: IModelClient = {
		async respond(request, signal, onDelta, onOutput) {
			if (!isCompaction(request)) return model.respond(request);
			reached();
			await resumed;
			return model.respond(request);
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: client, extraTools: [slow], backgroundAfterMs: 10, now: () => now });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 } });
	runtime.runs.start();
	runtime.runs.pause(host.memberId);
	for (let index = 0; index < 66; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();
	const optimizations = () => model.requests.filter(isCompaction).length;
	const runs = () => runtime.runs.list(host.memberId).map(run => `${run.kind}/${run.status}/${run.requestCount}`);
	assert.deepEqual(runtime.tasks.list(host.memberId, { runningOnly: true }).map(task => task.status), ['running']);

	advance(55 * 60_000);
	runtime.runs.checkIdleCompaction();
	await reachedOptimization;
	assert.deepEqual([runtime.runs.isRunning(host.memberId), runtime.runs.isIdleCompacting(host.memberId)], [true, true]);

	// 任务在整理期间结束：结果进时间线，成员先不运行（它正在整理）。
	release('慢活的结果');
	await runtime.tasks.idle();
	assert.equal(runtime.runs.isIdleCompacting(host.memberId), true);
	// 整理运行还在进行，没有开始新的回复运行。
	assert.deepEqual(runs(), ['optimization/running/1', 'response/completed/2']);
	const result = runtime.timeline.all(host.memberId).find(item => item.kind === 'task_result');
	assert.ok(result?.kind === 'task_result', '任务结果在时间线里');
	assert.equal(result.task.wokeFromIdle, true, '整理期间结束的任务结果也算把成员叫起来的那一次');

	// 整理结束，成员接着运行：这次运行排在整理之后，并带来新的机会。
	resume();
	await runtime.runs.idle();
	assert.deepEqual(runs(), ['response/completed/1', 'optimization/completed/1', 'response/completed/2']);
	assert.equal(optimizations(), 1);
	const reply = model.requests.filter(request => !isCompaction(request)).at(-1)!;
	assert.ok(JSON.stringify(reply.input).includes('No background tasks remain to wake you again.'), '任务结果里写明了这是最后一次叫醒');
	const status = runtime.runs.idleCompaction(host.memberId);
	assert.deepEqual([status.chance, status.idleSince, status.outcome], [true, now, null]);
	await runtime.close();
});

test('缓存过期前整理：到时间时成员暂停、等更新重启的确认，就作废', async t => {
	const paused = await idleSetup(t);
	paused.advance(20 * 60_000);
	paused.runtime.runs.pause(paused.host.memberId);
	paused.advance(40 * 60_000);
	await paused.check();
	assert.equal(paused.optimizations(), 0);
	assert.deepEqual(paused.status().outcome, { kind: 'skipped', reason: 'paused' });
	// 恢复后不会补做。
	paused.runtime.runs.resume(paused.host.memberId);
	await paused.runtime.runs.idle();
	for (let index = 0; index < 2; index++) {
		paused.advance(55 * 60_000);
		await paused.check();
	}
	assert.equal(paused.optimizations(), 0);
	await paused.runtime.close();

	const barrier = await idleSetup(t);
	barrier.advance(55 * 60_000);
	barrier.runtime.runs.beginRestartBarrier('test', 5 * 60_000);
	await barrier.check();
	assert.equal(barrier.optimizations(), 0);
	assert.deepEqual(barrier.status().outcome, { kind: 'skipped', reason: 'barrier' });
	await barrier.runtime.close();
});

test('缓存过期前整理：成员被删除后不再检查；恢复的成员要运行一次才有新的机会', async t => {
	const { runtime, host, advance, check, optimizations } = await idleSetup(t);
	runtime.memberFolders.remove(host.memberId);
	advance(55 * 60_000);
	await check();
	assert.equal(optimizations(), 0);

	runtime.memberFolders.restore(host.memberId);
	advance(55 * 60_000);
	await check();
	assert.equal(optimizations(), 0, '恢复后还没运行过，没有机会');
	await runtime.close();
});

test('缓存过期前整理：电脑睡眠跨过了 K 分钟不补做', async t => {
	const { runtime, advance, check, optimizations, status } = await idleSetup(t);
	// 两次检查之间隔了 58 分钟：超过 K 太多，缓存早过期了。
	advance(58 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	assert.deepEqual(status().outcome, { kind: 'skipped', reason: 'missed' });
	for (let index = 0; index < 3; index++) {
		advance(55 * 60_000);
		await check();
	}
	assert.equal(optimizations(), 0);
	await runtime.close();
});

test('缓存过期前整理：运行时启动后成员还没运行过，没有机会', async t => {
	const runtime = testRuntime(t);
	const host = addAi(runtime, '沈安', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 3 } });
	runtime.runs.start();
	runtime.runs.checkIdleCompaction();
	assert.deepEqual(runtime.runs.idleCompaction(host.memberId), { enabled: true, tokens: 80_000, idleMinutes: 3, chance: false, idleSince: null, outcome: null });
	await runtime.close();
});

test('缓存过期前整理：空闲时把 K 调小到已经超过，机会作废；没超过的照常计时', async t => {
	const { runtime, human, host, advance, check, optimizations, status } = await idleSetup(t);
	advance(30 * 60_000);
	runtime.memberFolders.setIdleCompaction(host.memberId, { enabled: true, tokens: 80_000, idleMinutes: 20 });
	assert.deepEqual(status().outcome, { kind: 'skipped', reason: 'late' });
	advance(60 * 60_000);
	await check();
	assert.equal(optimizations(), 0);

	// 再运行一次；空闲 10 分钟时先把 K 调回 55，再调到 20：两次都没到，机会保留，还差 10 分钟。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '还在吗');
	await runtime.runs.idle();
	advance(10 * 60_000);
	runtime.memberFolders.setIdleCompaction(host.memberId, { enabled: true, tokens: 80_000, idleMinutes: 55 });
	runtime.memberFolders.setIdleCompaction(host.memberId, { enabled: true, tokens: 80_000, idleMinutes: 20 });
	assert.deepEqual([status().chance, status().outcome], [true, null]);
	advance(9 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 1);
	await runtime.close();
});

test('缓存过期前整理：空闲时把 K 调大，机会保留，按新的 K 接着等', async t => {
	const { runtime, host, advance, check, optimizations, status } = await idleSetup(t);
	// 空闲 60 分钟（已经超过原来的 55 分钟）时把 K 调到 120：还没到新的 K，机会保留。
	advance(60 * 60_000);
	runtime.memberFolders.setIdleCompaction(host.memberId, { enabled: true, tokens: 80_000, idleMinutes: 120 });
	assert.deepEqual([status().chance, status().outcome], [true, null]);
	advance(59 * 60_000);
	await check();
	assert.equal(optimizations(), 0);
	advance(60_000);
	await check();
	assert.equal(optimizations(), 1);
	await runtime.close();
});

test('缓存过期前整理：空闲已到 K 时只改阈值或关掉开关也作废，按当时的原因记，不整理', async t => {
	const raised = await idleSetup(t);
	raised.advance(55 * 60_000);
	// 空闲已到 K：只把阈值调高，照样不整理（否则下一次检查就是一次缓存已过期的整理）。
	raised.runtime.memberFolders.setIdleCompaction(raised.host.memberId, { enabled: true, tokens: 1_000_000, idleMinutes: 55 });
	assert.deepEqual(raised.status().outcome, { kind: 'skipped', reason: 'below' });
	await raised.check();
	assert.equal(raised.optimizations(), 0);
	await raised.runtime.close();

	const off = await idleSetup(t);
	off.advance(55 * 60_000);
	off.runtime.memberFolders.setIdleCompaction(off.host.memberId, { enabled: false, tokens: 80_000, idleMinutes: 55 });
	assert.deepEqual(off.status().outcome, { kind: 'skipped', reason: 'off' });
	await off.check();
	assert.equal(off.optimizations(), 0);
	await off.runtime.close();

	// 开关关着、睡过 K 之后检查：本来就关着，记「开关没开」，不是「漏了检查」。
	const asleep = await idleSetup(t, { idleCompaction: { enabled: false, tokens: 80_000, idleMinutes: 55 } });
	asleep.advance(58 * 60_000);
	await asleep.check();
	assert.deepEqual(asleep.status().outcome, { kind: 'skipped', reason: 'off' });
	await asleep.runtime.close();

	// 开关关着睡过 K 之后才打开：记「空闲已超过 K 分钟」。
	const late = await idleSetup(t, { idleCompaction: { enabled: false, tokens: 80_000, idleMinutes: 55 } });
	late.advance(58 * 60_000);
	late.runtime.memberFolders.setIdleCompaction(late.host.memberId, { enabled: true, tokens: 80_000, idleMinutes: 55 });
	assert.deepEqual(late.status().outcome, { kind: 'skipped', reason: 'late' });
	await late.check();
	assert.equal(late.optimizations(), 0);
	await late.runtime.close();
});

test('缓存过期前整理：两个成员同时到时间，各自整理，不互相等待', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: model, now: () => now });
	const human = runtime.members.createHuman('张三');
	const members = [addAi(runtime, '沈安', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 } }), addAi(runtime, '陈屿', { idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 } })];
	model.script = (_, _index, request) => isCompaction(request) ? proposal([{ op: 'prune', ids: processable(request).slice(0, 10) }]) : [];
	runtime.runs.start();
	for (const member of members) {
		runtime.runs.pause(member.memberId);
		for (let index = 0; index < 66; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: member.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
		runtime.runs.resume(member.memberId);
		await runtime.runs.idle();
	}
	now += 55 * 60_000;
	runtime.runs.checkIdleCompaction();
	await runtime.runs.idle();
	for (const member of members) {
		assert.deepEqual(runtime.runs.list(member.memberId).map(run => `${run.kind}/${run.status}`), ['optimization/completed', 'response/completed']);
		assert.equal(runtime.runs.idleCompaction(member.memberId).outcome?.kind, 'compacted');
	}
	await runtime.close();
});

test('按比例分摊取整后加起来正好等于总数', () => {
	assert.deepEqual(distribute({ a: 1, b: 1, c: 1 }, 10), { a: 4, b: 3, c: 3 });
	assert.deepEqual(distribute({ a: 3, b: 1 }, 2), { a: 2, b: 0 });
	assert.deepEqual(distribute({ a: 0, b: 0 }, 5), { a: 0, b: 0 });
});

test('请求前失败立即拦截，同一批未读跨重启只自动恢复一次，静默内容不会重放', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	const { runtime, memberId, model, send, records } = await beforeRequestSetup(t, (_, _i, request) => isCompaction(request) ? [say('不知道')] : []);
	const { runs, timeline } = runtime;
	const events: string[] = [];
	runtime.events.subscribe(({ event }) => { if (event.type === 'compactionCooldown.changed') events.push(event.memberId); });
	assert.equal(records().length, 1);
	assert.equal(records()[0]!.requests.length, 2);
	assert.match(runs.stopReason(memberId)!.error, /上下文整理失败/);
	assert.equal(runs.cooldown(memberId), undefined);
	timeline.appendChangeNotice(memberId, { text: '静默内容', brief: '静默' });
	await runs.idle();
	assert.equal(records().length, 1);
	send('新的唤醒');
	await runs.idle();
	assert.equal(records()[1]?.schedule?.failures, 2);
	assert.equal(runs.cooldown(memberId), undefined);
	runs.optimize(memberId);
	await runs.idle();
	assert.equal(records()[2]!.trigger, 'manual');
	assert.deepEqual(runs.cooldown(memberId), { until: Date.now() + 420_000, blocksReplies: true });
	assert.throws(() => runs.retry(memberId), /冷却/);
	send('冷却中待处理');
	await runs.shutdown();
	runs.start();
	assert.equal(runs.cooldown(memberId)?.blocksReplies, true);
	t.mock.timers.tick(419_999);
	await runs.idle();
	assert.equal(records().length, 3);
	t.mock.timers.tick(1);
	await runs.idle();
	assert.equal(records().length, 4);
	assert.equal(records()[3]!.schedule?.recovered, true);
	assert.equal(records()[3]!.schedule?.failures, 1);
	assert.equal(events.length, 2);
	for (let i = 0; i < 2; i++) {
		runs.retry(memberId);
		await runs.idle();
	}
	assert.ok(runs.cooldown(memberId));
	t.mock.timers.tick(420_000);
	await runs.idle();
	await runs.shutdown();
	runs.start();
	timeline.appendChangeNotice(memberId, { text: '仍为静默内容', brief: '静默' });
	await runs.idle();
	assert.equal(records().length, 6);
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 1);
	model.script = (_, _i, req) => isCompaction(req) ? proposal([{ op: 'prune', ids: processable(req) }]) : [];
	send('再次唤醒');
	await runs.idle();
	assert.equal(records().length, 7);
	assert.equal(runs.stopReason(memberId), undefined);
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 2);
	assert.equal(runs.hasPendingWake(memberId), false);
});

test('空闲与手动失败合计，低于七成仍可回复，冷却中手动成功立即解除', async t => {
	const { runtime, host, advance, check, model, now } = await idleSetup(t);
	const { runs } = runtime;
	const { memberId } = host;
	model.script = (_, _i, req) => isCompaction(req) ? [say('无效')] : [];
	advance(55 * 60_000);
	await check();
	for (let i = 0; i < 2; i++) {
		runs.optimize(memberId);
		await runs.idle();
	}
	assert.deepEqual(runs.cooldown(memberId), { until: now() + 420_000, blocksReplies: false });
	runtime.timeline.appendUserInput(memberId, { text: '仍可正常运行' });
	await runs.idle();
	assert.equal(runs.hasPendingWake(memberId), false);
	assert.equal(runs.list(memberId)[0]?.kind, 'response');
	advance(1000);
	runs.optimize(memberId);
	await runs.idle();
	assert.equal(runs.cooldown(memberId)?.until, now() + 420_000);
	model.script = (_, _i, req) => isCompaction(req) ? proposal([{ op: 'prune', ids: processable(req) }]) : [];
	runs.optimize(memberId);
	await runs.idle();
	assert.equal(runs.cooldown(memberId), undefined);
	await runtime.close();
});

test('低压缩重问中止不回退，不清除也不增加失败次数，跨重启仍然有效', async t => {
	const { runtime, memberId, model, records } = await beforeRequestSetup(t, (_, _i, req) => isCompaction(req) ? [say('无效')] : []);
	let asks = 0;
	model.script = (_, _i, req) => {
		if (!isCompaction(req)) return [];
		if (++asks === 1) return proposal([{ op: 'prune', ids: processable(req).slice(0, 1) }]);
		runtime.runs.pause(memberId);
		throw new ModelError('server', '已中止', false);
	};
	runtime.runs.retry(memberId);
	await runtime.runs.idle();
	assert.deepEqual(records().map(r => r.status), ['failed', 'stopped']);
	assert.equal(runtime.timeline.all(memberId).filter(item => item.contextState === 'pruned').length, 0);
	assert.equal(runtime.db.get(`SELECT 1 FROM model_requests WHERE status='running'`), undefined);
	await runtime.runs.shutdown();
	runtime.runs.start();
	model.script = () => [say('无效')];
	runtime.runs.resume(memberId);
	await runtime.runs.idle();
	assert.equal(records().at(-1)?.schedule?.failures, 2);
	assert.equal(runtime.runs.cooldown(memberId), undefined);
});

test('七成线上的工具结果在冷却到期、重启屏障解除后只读一次，不重做工具', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0, now: () => Date.now() });
	t.after(() => runtime.close());
	const human = runtime.members.createHuman('张三');
	const { memberId } = addAi(runtime, '沈安', { directMessage: 'all' });
	const { runs, timeline } = runtime;
	let ready = false;
	model.script = (_, index, request) => {
		if (isCompaction(request)) return ready ? proposal([{ op: 'prune', ids: processable(request) }]) : [say('无效')];
		if (index === 1) return { output: [sendCall('send', human, '已发')], usage: { inputTokens: 70_000, cachedTokens: 0, outputTokens: 1 } };
		return [say('收到')];
	};
	runs.start();
	for (const text of ['你好'.repeat(14_000), ORDER]) {
		timeline.appendUserInput(memberId, { text });
		await runs.idle();
	}
	for (let i = 0; i < 2; i++) {
		runs.retry(memberId);
		await runs.idle();
	}
	assert.ok(runs.cooldown(memberId));
	assert.equal(runtime.work.snapshot(memberId).state, 'pending');
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 2);
	ready = true;
	runs.beginRestartBarrier('hold', 600_000);
	t.mock.timers.tick(420_000);
	await runs.idle();
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 2);
	runs.cancelRestartBarrier();
	await runs.idle();
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 3);
	assert.equal((model.requests.at(-1)!.input.at(-1) as any).type, 'function_call_output');
	assert.equal(timeline.all(memberId).filter(item => item.kind === 'tool_result').length, 1);
	assert.equal(runs.stopReason(memberId), undefined);
	assert.equal(runtime.work.snapshot(memberId).state, 'quiescent');
});

test('第三次失败后手动成功立即解冷却，删除、恢复和旧计时器不重复唤醒', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	const { runtime, memberId, model, records } = await beforeRequestSetup(t, (_, _i, req) => isCompaction(req) ? [say('无效')] : []);
	const { runs } = runtime;
	for (let i = 0; i < 2; i++) {
		runs.retry(memberId);
		await runs.idle();
	}
	assert.ok(runs.cooldown(memberId));
	runtime.memberFolders.remove(memberId);
	assert.equal(runs.cooldown(memberId), undefined);
	runtime.restoreMember(memberId);
	await runs.idle();
	assert.ok(runs.cooldown(memberId));
	assert.equal(records().length, 3);
	model.script = (_, _i, req) => isCompaction(req) ? proposal([{ op: 'prune', ids: processable(req) }]) : [];
	runs.optimize(memberId);
	await runs.idle();
	assert.equal(runs.cooldown(memberId), undefined);
	assert.equal(runs.hasPendingWake(memberId), false);
	assert.equal(runs.stopReason(memberId), undefined);
	assert.equal(records().length, 4);
	t.mock.timers.tick(421_000);
	await runs.idle();
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 2);
});

test('回退的第一份请求仅校验整理预算，下一轮任务收到提示，正常完成后提示消失', async t => {
	let attempt = 0;
	const { runtime, memberId, model, records } = await beforeRequestSetup(t, (_, _i, req) => {
		if (!isCompaction(req)) return [];
		const first = ++attempt === 1;
		return { output: first ? proposal([{ op: 'prune', ids: processable(req).slice(0, 1) }]) : [say('无效')],
			usage: { inputTokens: first ? 79_000 : 130_000, cachedTokens: 0, outputTokens: 1 } };
	});
	const { context, optimizer } = runtime.runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const member = runtime.members.requireAi(memberId);
	const prefix = () => context.prefix(member);
	const record = records()[0]!;
	const applied = runtime.db.get<{ estimate: number }>('SELECT estimated_input_tokens AS estimate FROM model_requests WHERE request_id = ?', record.appliedRequestId!)!;
	assert.equal(record.compactionRatio, 79_000 / applied.estimate);
	assert.equal(runtime.runs.contextUsage(memberId).usedTokens, record.estimate.after);
	model.script = (_, _i, req) => isCompaction(req) ? proposal([{ op: 'prune', ids: processable(req).slice(0, 10) }]) : [];
	runtime.runs.retry(memberId);
	await runtime.runs.idle();
	assert.match(taskOf(model.requests[3]!), /The previous compaction reduced/);
	assert.doesNotMatch(JSON.stringify(model.requests.at(-1)!.input), /The previous compaction reduced/);
	const future = optimizer.request(member, prefix(), 100_000);
	assert.ok(future);
	assert.doesNotMatch(JSON.stringify(future.input), /The previous compaction reduced/);
});

test('整理失败后换大窗口收到新内容，普通模型失败只试一次，不能沿用旧的被拦位置', async t => {
	const { runtime, memberId, model, send } = await beforeRequestSetup(t, (_, _i, req) => isCompaction(req) ? [say('无效')] : []);
	const { optimizer } = runtime.runs as unknown as { optimizer: Optimizer };
	const measure = optimizer.measured.bind(optimizer);
	optimizer.measured = (...args) => ({ ...measure(...args), tokens: 50_000, budget: 50_000, basis: 'estimate', reason: 'no_report' });
	let attempts = 0;
	model.script = () => {
		if (++attempts <= 2) throw new ModelError('server', '普通请求失败', false);
		return [];
	};
	send('新唤醒');
	await runtime.runs.idle();
	assert.equal(attempts, 1);
	assert.equal(runtime.runs.stopReason(memberId)?.error, '调用模型出错');
});

test('到七成只有最近内容允许读取，超过窗口拒绝；变动说明计入实际发出前的判断', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const { optimizer, snapshots } = runtime.runs as unknown as { optimizer: Optimizer; snapshots: ContextSnapshots };
	let tokens = 70_000;
	const measure = optimizer.measured.bind(optimizer);
	optimizer.measured = (...args) => ({ ...measure(...args), tokens, budget: tokens, basis: 'estimate', reason: 'no_report' });
	runtime.runs.start();
	runtime.timeline.appendUserInput(memberId, { text: '必须先读的内容' });
	await runtime.runs.idle();
	assert.equal(model.requests.length, 1);
	tokens = 69_999;
	const prepare = snapshots.prepare.bind(snapshots);
	snapshots.prepare = (...args) => {
		tokens = 100_001;
		runtime.timeline.appendChangeNotice(memberId, { text: '较长的变动说明', brief: '说明' });
		return prepare(...args);
	};
	runtime.timeline.appendUserInput(memberId, { text: '第二次' });
	await runtime.runs.idle();
	assert.equal(model.requests.length, 1);
	assert.match(runtime.runs.stopReason(memberId)!.error, /超过对话模型上限 100000/);
	assert.equal(runtime.runs.cooldown(memberId), undefined);
});

test('达到非分段三轮上限仍需整理时冷却，已生效的各轮照常保留', async t => {
	const { runtime, memberId, model, records } = await beforeRequestSetup(t, (_, _i, req) => isCompaction(req) ? [say('无效')] : []);
	const { optimizer } = runtime.runs as unknown as { optimizer: Optimizer };
	runtime.runs.retry(memberId);
	await runtime.runs.idle();
	assert.equal(records().at(-1)?.schedule?.failures, 2);
	const measure = optimizer.measured.bind(optimizer);
	optimizer.measured = (...args) => ({ ...measure(...args), tokens: 70_000, budget: 70_000, basis: 'estimate', reason: 'no_report' });
	model.script = (_, _i, req) => isCompaction(req) ? proposal([{ op: 'prune', ids: processable(req).slice(0, 5) }]) : [];
	runtime.runs.retry(memberId);
	await runtime.runs.idle();
	const completed = records().slice(2);
	assert.equal(completed.length, 3);
	assert.ok(completed.every(record => record.status === 'completed' && record.requests.length === 1 && !record.schedule?.failures));
	assert.deepEqual(completed.map(record => !!record.schedule?.until), [false, false, true]);
	assert.match(runtime.runs.stopReason(memberId)!.error, /已连续整理 3 轮/);
	assert.equal(model.requests.filter(req => !isCompaction(req)).length, 1);
});

test('最早一组超过整理预算时不发越限请求，错误写进记录，普通回复也停下', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'big', contextWindow: 500_000 }, { model: 'small', contextWindow: 100_000 }]), modelClient: model });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	model.script = (_, index) => index === 0 ? [say('A'.repeat(340_000))] : [];
	runtime.runs.start();
	// 第二组超过窗口的 5%，确保第一组在可整理范围内。
	for (const text of ['大量信息', '保护后面一组'.repeat(1_500)]) {
		runtime.timeline.appendUserInput(memberId, { text });
		await runtime.runs.idle();
	}
	runtime.memberFolders.setModel(memberId, { provider: 'test', name: 'small' }, null);
	runtime.timeline.appendUserInput(memberId, { text: '切换模型后继续' });
	await runtime.runs.idle();
	assert.equal(model.requests.length, 2);
	assert.match(runtime.runs.stopReason(memberId)!.error, /超出整理预算/);
	const last = runtime.timeline.all(memberId).at(-1)!;
	assert.ok(last.kind === 'optimization');
	assert.deepEqual(last.optimization.requests, []);
});

test('旧版整理记录兼容，跳过停止和坏记录，成功隔断连续失败', async t => {
	const now = Date.now();
	const runtime = testRuntime(t, { now: () => now, models: testModels() });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const write = (status: 'failed' | 'completed' | 'stopped') => runtime.timeline.appendOptimization(memberId, {
		trigger: 'after_run', status, error: null, startedAt: now, endedAt: now, requests: [], estimate: { before: 100, after: null },
	});
	write('failed');
	write('failed');
	write('stopped');
	write('failed');
	const broken = write('completed');
	runtime.db.run('UPDATE timeline_items SET payload_json = ? WHERE item_id = ?', '{', broken);
	runtime.runs.start();
	assert.deepEqual(runtime.runs.cooldown(memberId), { until: now + 420_000, blocksReplies: true });
	await runtime.runs.shutdown();
	write('completed');
	write('failed');
	write('failed');
	runtime.runs.start();
	assert.equal(runtime.runs.cooldown(memberId), undefined);
});

/** 首批输入建立真实的校准锚点，第二批仍未读。按当前工具和说明的长度把输入调到指定占用。 */
async function calibratedSetup(t: TestContext, scale: number, target: number, recentRatio?: number) {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const { runs, timeline } = runtime;
	const { context, optimizer } = runs as unknown as { context: ContextBuilder; optimizer: Optimizer };
	const count = (request: IModelRequest) => scale * (estimateTokens(request.input) + estimateTokens(request.tools));
	model.script = (_, _index, request) => ({ output: [], usage: { inputTokens: count(request), cachedTokens: 0, outputTokens: 0 } });
	runs.start();
	runs.pause(memberId);
	const send = (n: number) => timeline.appendUserInput(memberId, { text: 'a'.repeat(n) });
	// 将已实报部分放在七成线下；新增消息独立计入，装载保护另行验证。
	const start = scale === 1 ? 40_000 : 68_800;
	const initial = optimizer.estimate(runtime.members.requireAi(memberId), context.prefix(runtime.members.requireAi(memberId)));
	const bytes = Math.floor((start / scale - initial) * 4 / 9);
	for (let i = 0; i < 9; i++) send(bytes - 90);
	runs.resume(memberId);
	await runs.idle();
	runs.pause(memberId);
	const member = runtime.members.requireAi(memberId);
	const prefix = context.prefix(member);
	const used = () => optimizer.inputTokens(member, prefix);
	const add = Math.floor((target - used()) / scale);
	for (let i = 0; i < 8; i++) send(Math.floor(add / 2) - 80);
	const raw = optimizer.estimate(member, prefix);
	assert.ok(Math.abs(raw * scale - target) < 500, `${raw} × ${scale} / ${target}`);
	assert.equal(used(), count(model.requests[0]!) + raw - count(model.requests[0]!) / scale);
	assert.ok(used() >= 70_000, `预计 ${used()}`);
	const build = (window: number) => optimizer.request(member, prefix, window)!;
	return { runtime, memberId, model, optimizer, build, count };
}

for (const scale of [2, 3]) {
	test(`校准 ${scale} 倍：说明使整份超八成，分段只带能放下的连续前缀，最终估算含工具和分段说明`, async t => {
		const { runtime, memberId, build, model, count } = await calibratedSetup(t, scale, 78_200);
		const full = build(110_000);
		const task = estimateTokens(full.input.slice(-1));
		assert.equal(full.partialTokens, undefined);
		assert.ok(full.inputTokens < full.before * scale);
		assert.ok(full.inputTokens + task < 80_000 && scale * (full.before + task) > 80_000);
		const partial = build(100_000);
		assert.equal(partial.before, full.before);
		assert.ok(partial.partialTokens && !partial.overBudget);
		assert.equal(partial.retryBudget, 100_000 - partial.partialTokens * scale);
		assert.deepEqual(partial.input.slice(0, -1), full.input.slice(0, partial.input.length - 1));
		// 收紧到刚好容纳当前分段，少一个 token 就必须少带一组，记录也跟着更新。
		const edge = Math.ceil(partial.partialTokens * scale / 0.8);
		assert.equal(build(edge).partialTokens, partial.partialTokens);
		const shorter = build(edge - 1);
		assert.ok(shorter.partialTokens && shorter.partialTokens < partial.partialTokens && !shorter.overBudget);
		assert.equal(shorter.partialTokens, estimateTokens(shorter.input) + estimateTokens(model.requests[0]!.tools));
		model.script = () => [say('无效')];
		runtime.runs.resume(memberId);
		await runtime.runs.idle();
		const [first, second] = model.requests.filter(isCompaction);
		assert.ok(first && second);
		assert.ok(count(first) <= 80_000);
		assert.equal(count(first), scale * partial.partialTokens);
		assert.deepEqual(second.input.slice(0, first.input.length), first.input);
		assert.deepEqual(second.tools, first.tools);
		assert.equal(second.promptCacheKey, first.promptCacheKey);
		const record = runtime.timeline.all(memberId).find(item => item.kind === 'optimization');
		assert.equal(record?.optimization.partialTokens, partial.partialTokens);
	});
}

for (const errors of [700, 900, 1_250, 2_550]) {
	test(`校准 3 倍：${errors} 个无效编号，只追加问题摘要，重问输入不过窗口`, async t => {
		const { runtime, memberId, model, count } = await calibratedSetup(t, 3, 74_250);
		model.script = (_, index, request) => ({
			output: index === 1 ? proposal([{ op: 'prune', ids: Array.from({ length: errors }, (_, i) => 1000 + i) }]) : [say('无效')],
			usage: { inputTokens: count(request), cachedTokens: 0, outputTokens: 0 },
		});
		runtime.runs.resume(memberId);
		await runtime.runs.idle();
		const requests = model.requests.filter(isCompaction);
		const first = requests[0]!;
		assert.ok(count(first) <= 80_000);
		assert.doesNotMatch(taskOf(first), /only part of it is provided/);
		assert.equal(requests.length, 2);
		const retry = requests[1]!;
		assert.ok(count(retry) < 100_000);
		assert.deepEqual(retry.input.slice(0, first.input.length), first.input);
		assert.equal(retry.input.length, first.input.length + 1);
		const text = JSON.stringify(retry.input.at(-1));
		assert.ok(text.includes(`Nonexistent content numbers in summarize or prune operations (${errors}): 1000, 1001`));
		assert.ok(text.includes(`1028, 1029 (${errors - 30} more not shown)`));
		assert.doesNotMatch(text, /1030/);
		assert.match(text, /The previous output is omitted/);
		const record = runtime.timeline.all(memberId).find(item => item.kind === 'optimization')!;
		assert.equal(record.optimization.requests[0]!.problemCount, errors);
		assert.equal(record.optimization.requests[0]!.retryMode, 'feedback_only');
		assert.equal(model.requests.filter(request => !isCompaction(request)).length, 1);
	});
}

test('重问按首请求含工具的整份估算提高倍率，过小或无效报告不能放宽预算，等于窗口时不发', async t => {
	const { optimizer, build, model } = await calibratedSetup(t, 2, 74_000);
	const request = build(100_000);
	assert.equal(request.firstEstimate, estimateTokens(request.input) + estimateTokens(model.requests[0]!.tools));
	const output = [say('a'.repeat(32_000))];
	const retry = (reported?: number) => optimizer.retryInput(request, output, { problems: [] }, '再压缩', reported);
	assert.ok(retry());
	// 仅收紧基数仍装得下，按更高的实测比值换算新增内容才会超限。
	const extra = estimateTokens(retry()!.input.slice(request.input.length));
	assert.ok(83_000 + 2 * extra < 100_000 && 83_000 + 83_000 / request.firstEstimate * extra > 100_000);
	assert.equal(retry(83_000), undefined);
	for (const report of [undefined, 0, NaN, -1, 1, Infinity]) {
		assert.ok(retry(report));
		assert.equal(optimizer.retryInput(request, [say('a'.repeat(50_000))], { problems: [] }, '再压缩', report), undefined);
	}
	const exact = { ...request, retryBudget: extra * 2 };
	assert.equal(optimizer.retryInput(exact, output, { problems: [] }, '再压缩'), undefined);
	assert.ok(optimizer.retryInput({ ...exact, retryBudget: exact.retryBudget + 1 }, output, { problems: [] }, '再压缩'));
});

for (const mode of ['上批已读后静默积压', '上批未读且只追加静默消息', '上批未读但有新唤醒'] as const) {
	test(`跨重启按批次领取冷却恢复机会：${mode}`, async t => {
		t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
		const model = new FakeModel();
		const runtime = testRuntime(t, {
			models: testModels([{ model: 'small', contextWindow: 100_000 }, { model: 'large', contextWindow: 180_000 }]),
			modelClient: model, now: () => Date.now(),
		});
		t.after(() => runtime.close());
		const { runs, timeline } = runtime;
		const human = runtime.members.createHuman('张三');
		const { memberId } = addAi(runtime, '沈安');
		const { groupId } = runtime.groups.create(human.memberId, '讨论', [memberId]);
		const direct = (text: string) => runtime.messages.send(human.memberId, { kind: 'direct', memberId }, text);
		const quiet = () => runtime.messages.send(human.memberId, { kind: 'group', groupId }, '讨论'.repeat(1000));
		const records = () => timeline.all(memberId).flatMap(item => item.kind === 'optimization' ? [item.optimization] : []);
		const replies = () => model.requests.filter(req => !isCompaction(req)).length;
		const retry = async () => { runs.retry(memberId); await runs.idle(); };
		const restart = async () => { await runs.shutdown(); runs.start(); await runs.idle(); };
		model.script = (_, _index, req) => isCompaction(req) ? [say('无效')] : [];
		runs.start();
		for (let batch = 0; batch < 2; batch++) {
			runs.pause(memberId);
			for (let i = 0; i < 22; i++) direct('讨论'.repeat(1000));
			runs.resume(memberId);
			await runs.idle();
		}
		await retry();
		await retry();
		assert.equal(records().length, 3);
		assert.ok(runs.cooldown(memberId)?.blocksReplies);
		const read = mode === '上批已读后静默积压';
		if (read) {
			// 换到大窗口后首次恢复无需整理，读取完旧批时不会写新的调度记录。
			runtime.memberFolders.setModel(memberId, { provider: 'test', name: 'large' }, null);
			direct('换模型后继续');
			await runs.idle();
			assert.throws(() => runs.retry(memberId), /冷却/);
		}
		t.mock.timers.tick(419_999);
		await runs.idle();
		assert.equal(replies(), 1);
		t.mock.timers.tick(1);
		await runs.idle();
		assert.equal(replies(), read ? 2 : 1);
		assert.equal(records().at(-1)!.schedule!.recovered, true);
		await restart();
		if (read) {
			assert.equal(runs.hasPendingWake(memberId), false);
			for (let i = 0; i < 45 && !runs.hasPendingWake(memberId); i++) quiet();
			await runs.idle();
			assert.equal(timeline.hasPendingWake(memberId), false);
			assert.equal(runs.hasPendingWake(memberId), true);
		} else {
			quiet();
			await runs.idle();
		}
		assert.equal(records().length, 4);
		if (mode === '上批未读但有新唤醒') {
			direct('新增工作');
			await runs.idle();
		} else {
			await retry();
		}
		await retry();
		assert.equal(records().length, 6);
		assert.ok(runs.cooldown(memberId)?.blocksReplies);
		const alreadyTried = mode === '上批未读且只追加静默消息';
		assert.equal(records().at(-1)!.schedule!.recovered, alreadyTried);
		await restart();
		t.mock.timers.tick(420_000);
		await runs.idle();
		assert.equal(records().length, alreadyTried ? 6 : 7);
		await restart();
		assert.equal(records().length, alreadyTried ? 6 : 7);
		assert.equal(records().at(-1)!.schedule!.recovered, true);
	});
}

for (const grow of [true, false]) {
	test(`两次失败后低压缩生效，${grow ? '新增记忆使上下文变长，保留失败计数' : '上下文变短，清空失败计数'}，重启后再失败`, async t => {
		const invalid: Script = (_, _index, req) => isCompaction(req) ? [say('无效')] : [];
		const { runtime, memberId, model, records } = await beforeRequestSetup(t, invalid);
		const { runs } = runtime;
		runs.retry(memberId);
		await runs.idle();
		assert.equal(records().at(-1)!.schedule?.failures, 2);
		model.script = (_, _index, req) => isCompaction(req) ? proposal([
			{ op: 'prune', ids: processable(req).slice(0, 1) },
		], grow ? [{ op: 'memory_add', text: '新记忆'.repeat(900) }] : []) : [];
		runs.retry(memberId);
		await runs.idle();
		const applied = records()[2]!;
		assert.ok(applied.status === 'completed' && applied.lowReduction && applied.estimate.after !== null);
		assert.equal(applied.estimate.after > applied.estimate.before, grow);
		assert.equal(applied.schedule?.shortfalls, 1);
		assert.equal(applied.schedule?.failures ?? 0, grow ? 2 : 0);
		assert.equal(runs.cooldown(memberId), undefined);
		await runs.shutdown();
		model.script = invalid;
		runs.start();
		runs.retry(memberId);
		await runs.idle();
		assert.equal(records().length, 4);
		assert.equal(records()[3]!.schedule?.failures, grow ? 3 : 1);
		assert.equal(!!runs.cooldown(memberId), grow);
	});
}

/** 合成故障数据，不引用真实记忆。 */
function memoryEdits(count: number) {
	return Array.from({ length: count }, (_, i) => ({ op: 'memory_add', text: `临时日志-${i}，禁止回放此项` }));
}

for (const mode of ['改成合法摘要', '继续纯记忆', '附带禁止的记忆'] as const) {
	test(`首份只有 589 项记忆：${mode}，纠错只追加指令且禁止写入记忆`, async t => {
		let attempts = 0;
		const firstPlan = JSON.stringify({ ops: memoryEdits(589) });
		const { runtime, memberId, model, records } = await beforeRequestSetup(t, (_, _i, req) => {
			if (!isCompaction(req)) return [];
			if (++attempts === 1) return [think('rs_memory_only'), say(firstPlan)];
			if (mode === '继续纯记忆') return proposal([], memoryEdits(660));
			return proposal([{ op: 'summarize', ids: processable(req).slice(0, 12), summary: '此前讨论已经结束。', keywords: ['讨论'] }],
				mode === '附带禁止的记忆' ? memoryEdits(1) : []);
		});
		assert.equal(attempts, 2);
		const [first, second] = model.requests.filter(isCompaction).slice(-2);
		assert.ok(first && second);
		assert.deepEqual(second.input.slice(0, -1), first.input);
		assert.deepEqual(second.tools, first.tools);
		assert.equal(taskOf(second), taskOf(first));
		assert.equal(second.promptCacheKey, first.promptCacheKey);
		const correction = (second.input.at(-1) as any).content[0].text;
		assert.match(correction, /589.*summarize.*prune.*Do not modify long-term memory.*"memory": \[\]/);
		assert.doesNotMatch(correction, /禁止回放此项/);
		assert.ok(correction.length <= 1_500);
		assert.equal(records().length, 1);
		const result = records()[0]!;
		assert.equal(result.requests.length, 2);
		assert.equal(result.requests[0]!.output, firstPlan);
		assert.equal(result.requests[0]!.retryMode, 'context_only');
		assert.match(result.requests[0]!.problems[0]!, /No summarize or prune operation.*589/);
		assert.equal(result.requests[0]!.problems.length, 2);
		const items = runtime.timeline.all(memberId);
		assert.equal(runtime.memories.read(memberId), '');
		assert.ok(!items.some(item => item.kind === 'memory_change' || item.kind === 'pruning'));
		if (mode === '继续纯记忆') {
			assert.equal(result.status, 'failed');
			assert.match(result.error!, /两次方案均只有长期记忆修改/);
			assert.equal(result.schedule?.failures, 1);
			assert.match(result.requests[1]!.problems[0]!, /660/);
			assert.equal(model.requests.filter(r => !isCompaction(r)).length, 1);
			assert.ok(items.every(item => item.kind !== 'summary' && item.contextState !== 'pruned' && item.contextState !== 'summarized'));
		} else {
			assert.equal(result.status, 'completed');
			assert.equal(items.filter(item => item.kind === 'summary').length, 1);
			assert.equal(model.requests.filter(r => !isCompaction(r)).length, 2);
			assert.equal(result.requests[1]!.problems.length, mode === '附带禁止的记忆' ? 1 : 0);
			if (mode === '附带禁止的记忆') assert.match(result.requests[1]!.problems[0]!, /Memory edits are disabled/);
		}
	});
}

for (const count of [5, 589]) {
	test(`有效压缩附带 ${count} 项超限记忆：只请求一次，保留压缩并跳过整组记忆`, async t => {
		const { runtime, memberId, records, model } = await beforeRequestSetup(t, (_, _i, req) => isCompaction(req)
			? proposal([{ op: 'prune', ids: processable(req).slice(0, 12) }], memoryEdits(count)) : []);
		const [result] = records();
		assert.equal(result!.status, 'completed');
		assert.deepEqual(result!.schedule, {});
		assert.equal(model.requests.filter(isCompaction).length, 1);
		assert.equal(result!.requests[0]!.retryMode, undefined);
		assert.equal(result!.requests[0]!.memorySkipped, true);
		assert.ok(result!.requests[0]!.problems[0]!.includes(`${count} proposed memory edits. The limit is 4`));
		assert.equal(runtime.memories.read(memberId), '');
		const items = runtime.timeline.all(memberId);
		assert.equal(items.filter(item => item.contextState === 'pruned').length, 12);
		assert.equal(items.filter(item => item.kind === 'pruning').length, 1);
		assert.ok(!items.some(item => item.kind === 'memory_change'));
	});
}

test('不依赖上游 Schema：本地严格区分两个数组，旧格式、错位和无效编号不能单独写入记忆', async t => {
	const { build, optimizer, memberId } = await calibratedSetup(t, 2, 74_000);
	const request = build(100_000);
	const id = [...request.groups.keys()][0]!;
	const prune = { op: 'prune', ids: [id] };
	const check = (plan: unknown) => optimizer.check(memberId, request, [say(JSON.stringify(plan))]);
	for (const bad of [null, {}, { ops: [prune] }, { ops: [prune, ...memoryEdits(1)] }, { ops: [prune], memory: null },
		{ ops: [prune], memory: [], extra: true }, { ops: [], memory: [] }, { ops: [null], memory: memoryEdits(1) },
		{ ops: [{ op: 'prune', ids: [] }], memory: memoryEdits(1) }, { ops: [{ op: 'prune', ids: [99999] }], memory: memoryEdits(1) }]) {
		const result = check(bad);
		assert.deepEqual(result.context, []);
		assert.deepEqual(result.memory, []);
		assert.ok(result.problems.length > 0);
	}
	const misplaced = check({ ops: [prune, ...memoryEdits(1)], memory: [prune] });
	assert.equal(misplaced.context.length, 1);
	assert.deepEqual(misplaced.memory, []);
	assert.equal(misplaced.problems.length, 2);
	assert.equal(check({ ops: [prune], memory: memoryEdits(4) }).memory.length, 4);
	assert.equal(check({ ops: [prune], memory: memoryEdits(5) }).memory.length, 0);
});

test('整理只兼容纯正整数字符串，任一编号格式非法就跳过整项，不占用同项的有效编号', async t => {
	const { build, optimizer, memberId } = await calibratedSetup(t, 2, 74_000, 0);
	const request = build(100_000);
	const [a, b] = request.groups.keys();
	assert.ok(a && b);
	const valid = { op: 'prune', ids: [a, '  ' + b + ' ', String(a)] };
	const result = optimizer.check(memberId, request, proposal([valid]));
	assert.deepEqual(result.problems, []);
	assert.deepEqual(result.context, [{ op: 'prune', numbers: [a, b] }]);
	assert.deepEqual(result.numberCorrections, [{ kind: 'duplicate', number: a }]);

	// 夹杂字符的数字恰好指向可处理的内容，不能靠范围校验兜底。
	for (const id of ['-' + a, '+' + a, '0' + a, 'ID' + a, a + 'a', '#' + a, '[content ' + a + ']', 'I2D1', 'AAA',
		'1.0', '1e0', '1 2', '', ' ', '0', 0, -1, 1.5, null, true, [a], { id: a }, Number.MAX_SAFE_INTEGER + 1, '9007199254740992']) {
		const checked = optimizer.check(memberId, request, proposal([
			{ op: 'summarize', ids: [b, id], summary: '不应摘要' },
			{ op: 'prune', ids: [id, b] },
			{ op: 'prune', ids: [b] },
		]));
		assert.deepEqual(checked.context, [{ op: 'prune', numbers: [b] }], JSON.stringify(id));
		assert.deepEqual(checked.problems, [compactionPrompt.problems.idsNeedNumbers(2)], JSON.stringify(id));
	}
});

test('编号容错：工具结果只由同项已选的组覆盖，首问即可修正，不跨操作补选', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	t.after(() => runtime.close());
	const human = runtime.members.createHuman('张三');
	const { memberId } = addAi(runtime, '沈安');
	const { optimizer, context } = runtime.runs as unknown as { optimizer: Optimizer; context: ContextBuilder };
	model.script = (_, index) => index ? [] : [sendCall('a', human, '收到'), sendCall('b', human, '完成')];
	runtime.runs.start();
	for (const text of [LONG_ORDER, LONG_ORDER, '追加']) {
		runtime.timeline.appendUserInput(memberId, { text });
		await runtime.runs.idle();
	}
	const member = runtime.members.requireAi(memberId);
	const request = optimizer.request(member, context.prefix(member), 100_000)!;
	const items = runtime.timeline.all(memberId);
	const group = items.find(item => item.kind === 'model_output')!.contentNumber;
	const result = items.filter(item => item.kind === 'tool_result').at(-1)!.contentNumber;
	const first = items[0]!.contentNumber;
	assert.equal(request.numberGroups.get(result), group);
	assert.ok(!request.groups.has(result));
	const plan = { op: 'summarize', ids: [result, first, group], summary: '会议室已预订', keywords: ['会议室'] };
	for (const attempt of [1, 2] as const) {
		const checked = optimizer.check(memberId, request, proposal([plan]), { attempt });
		assert.deepEqual(checked.numberCorrections, [{ kind: 'covered', number: result, group }]);
		assert.deepEqual(checked.context[0]?.numbers, [first, group]);
		assert.equal(checked.contextInvalid, false);
		const incomplete = { ...plan, ids: [first, result] };
		const unselected = optimizer.check(memberId, request, proposal([incomplete]), { attempt });
		assert.deepEqual(unselected.context, []);
		assert.equal(unselected.numberCorrections, undefined);
		assert.ok(unselected.problems.includes(`${compactionPrompt.problems.notProcessable(1)}: ${result}`));
		// 不能只跳过摘要，却让另一项摘除它指向的原文。两种顺序和相反角色也一样。
		for (const overlap of [[incomplete, { op: 'prune', ids: [group] }], [{ ...plan, ids: [group] }, { op: 'prune', ids: [result] }],
			[{ ...plan, ids: [group] }, incomplete]]) {
			for (const ops of [overlap, [...overlap].reverse()]) {
				const other = optimizer.check(memberId, request, proposal(ops), { attempt });
				assert.deepEqual(other.context, []);
				assert.ok(other.problems.includes(`${compactionPrompt.problems.duplicated(1)}: ${group}`));
				assert.equal(other.numberCorrections, undefined);
			}
		}
		const over = optimizer.check(memberId, request, proposal([{ ...plan, ids: [group, result, result, result, result] }, { op: 'prune', ids: [first] }]), { attempt });
		assert.deepEqual(over.context, []);
		assert.equal(over.problemCount, 4);
	}
});

test('编号容错：每份独立限三处，只有纠错能过滤一个真正缺号；空项、越限和未带入的组不能放行', async t => {
	const { optimizer, memberId, build } = await calibratedSetup(t, 3, 78_200);
	const request = build(100_000);
	const [a, b, c, d] = request.groups.keys();
	assert.ok(a && b && c && d && request.partialTokens);
	const outside = [...request.numberGroups.keys()].find(n => !request.carriedNumbers.includes(n))!;
	assert.ok(outside);
	const prune = (...ids: number[]) => ({ op: 'prune', ids });
	const check = (ops: object[], attempt: 1 | 2 = 2) => optimizer.check(memberId, request, proposal(ops, memoryEdits(1)), { attempt });
	const mixed = [prune(a, a, b), prune(b, c, 99999)];
	assert.ok(check(mixed, 1).contextInvalid);
	const fixed = check(mixed);
	assert.equal(fixed.contextInvalid, false);
	assert.deepEqual(fixed.context.flatMap(op => op.numbers), [a, b, c]);
	assert.deepEqual(fixed.numberCorrections?.map(c => c.kind).sort(), ['duplicate', 'duplicate', 'missing']);
	assert.equal(fixed.memory.length, 1);
	const empty = check([prune(99999)]);
	assert.ok(empty.contextInvalid && !empty.context.length && !empty.memory.length && !empty.numberCorrections);
	const excluded = check([prune(a, outside), prune(d)]);
	assert.deepEqual(excluded.context, [{ op: 'prune', numbers: [d] }]);
	assert.equal(excluded.numberCorrections, undefined);
	assert.deepEqual(excluded.problems, [`${compactionPrompt.problems.notProcessable(1)}: ${outside}`]);
	for (const attempt of [1, 2] as const) {
		const exact = check([prune(a, a, a, a)], attempt);
		assert.ok(!exact.contextInvalid && exact.numberCorrections?.length === 3);
		for (const bad of [[prune(a, a, a, a, a)], [prune(a, a), prune(b, b), prune(c, c, c)],
			[prune(a), prune(a), prune(a), prune(a), prune(a)], [...mixed, prune(c)], [prune(a, 99999, 99999)], [prune(a, 99998), prune(b, 99999)]]) {
			const refused = check([...bad, prune(d)], attempt);
			assert.match(refused.problems[0]!, /Plan rejected/);
			assert.ok(refused.contextInvalid && !refused.context.length && !refused.memory.length && !refused.numberCorrections);
		}
	}
});

test('编号容错：跨摘要、摘要与摘除冲突不看先后，连锁冲突全部排除，其他操作照常校验', async t => {
	const { optimizer, memberId, build } = await calibratedSetup(t, 2, 74_000, 0);
	const request = build(100_000);
	const [a, b, c, d, e, f] = request.groups.keys();
	assert.ok(a && b && c && d && e && f);
	const prune = (...ids: number[]) => ({ op: 'prune', ids });
	const summary = (...ids: number[]) => ({ op: 'summarize', ids, summary: '摘要' });
	const ops = [summary(a, b), summary(b, c), prune(c, d), prune(d, e), summary(f)];
	for (const order of [ops, [...ops].reverse(), [...ops.slice(2), ...ops.slice(0, 2)]]) {
		for (const attempt of [1, 2] as const) {
			const checked = optimizer.check(memberId, request, proposal(order), { attempt });
			assert.equal(checked.contextInvalid, true);
			assert.deepEqual(checked.context.flatMap(op => op.numbers).sort(), [d, e, f].sort());
			assert.deepEqual(checked.context.find(op => op.op === 'summarize')?.numbers, [f]);
			assert.ok(checked.problems.some(line => line.includes(compactionPrompt.problems.duplicated(2))));
			assert.ok(checked.problems.some(line => line.includes(compactionPrompt.problems.redundant(1))));
			assert.equal(checked.numberCorrections, undefined);
		}
	}
	const all = optimizer.check(memberId, request, proposal([prune(a), summary(a), summary(a, b)], memoryEdits(1)), { attempt: 2 });
	assert.deepEqual([all.context, all.memory], [[], []]);
	// 无效操作的体积不能用来抵消剩余摘要；旧摘要处理要求也必须按最终操作集核对。
	const long = { ...summary(f), summary: 'x'.repeat(Math.ceil(request.groups.get(f)![0]!.tokens.other * 3.6)) };
	const length = optimizer.check(memberId, request, proposal([summary(a, b), prune(a, c, d, e), long], memoryEdits(1)), { attempt: 2 });
	assert.equal(length.problems[0], compactionPrompt.problems.summariesNotShorter);
	assert.deepEqual([length.context, length.memory], [[], []]);
	const old = optimizer.check(memberId, { ...request, summaryShare: 0.31 }, proposal([prune(d)], memoryEdits(1)), { attempt: 2 });
	assert.equal(old.problems[0], compactionPrompt.problems.summariesUnhandled('31%'));
	assert.deepEqual([old.context, old.memory], [[], []]);
});

test('编号容错：首问只需去重时不额外请求，按实际范围写摘要和摘除且保留原始输出', async t => {
	let original = '';
	const { runtime, memberId, records } = await beforeRequestSetup(t, (_, _i, req) => {
		if (!isCompaction(req)) return [];
		const ids = processable(req);
		original = JSON.stringify({ ops: [
			{ op: 'summarize', ids: [ids[0], ...ids.slice(0, 6)], summary: '此前讨论已结束。' },
			{ op: 'prune', ids: ids.slice(6, 12) }, { op: 'prune', ids: ids.slice(10, 14) },
		], memory: [] });
		return [say(original)];
	});
	const result = records()[0]!;
	assert.equal(result.status, 'completed');
	assert.equal(result.requests.length, 1);
	assert.equal(result.requests[0]!.output, original);
	assert.equal(result.requests[0]!.numberCorrections?.length, 3);
	assert.deepEqual(result.requests[0]!.problems, []);
	const entries = runtime.timeline.all(memberId);
	assert.equal(entries.filter(item => item.contextState === 'summarized').length, 6);
	assert.equal(entries.filter(item => item.contextState === 'pruned').length, 8);
	assert.equal(entries.find(item => item.kind === 'pruning')?.pruning.counts.messages, 8);
});

for (const mode of ['局部冲突', '整份超限', '低压缩回退'] as const) test(`编号容错：纠错落地与记忆同份，最多两问：${mode}`, async t => {
	let attempts = 0;
	const { runtime, memberId, records } = await beforeRequestSetup(t, (_, _i, req) => {
		if (!isCompaction(req)) return [];
		const ids = processable(req);
		const overflow = { op: 'prune', ids: Array(5).fill(ids[0]) };
		if (++attempts === 1) return proposal([mode === '低压缩回退' ? { op: 'prune', ids: [ids[0]] } : overflow], [{ op: 'memory_add', text: '首问' }]);
		const ops = mode === '局部冲突' ? [
			{ op: 'prune', ids: ids.slice(0, 2) }, { op: 'summarize', ids: ids.slice(1, 3), summary: '不应执行' },
		] : [overflow];
		return proposal([...ops, { op: 'prune', ids: ids.slice(3, 16) }], [{ op: 'memory_add', text: '第二问' }]);
	});
	const result = records()[0]!;
	assert.equal(attempts, 2);
	assert.equal(result.requests.length, 2);
	assert.equal(result.status, mode === '整份超限' ? 'failed' : 'completed');
	assert.equal(result.appliedRequestId, mode === '整份超限' ? undefined : result.requests[mode === '低压缩回退' ? 0 : 1]!.requestId);
	const items = runtime.timeline.all(memberId);
	assert.equal(items.filter(item => item.contextState === 'pruned').length, mode === '局部冲突' ? 13 : mode === '低压缩回退' ? 1 : 0);
	assert.equal(items.filter(item => item.kind === 'summary').length, 0);
	if (mode === '局部冲突') assert.ok(items.slice(0, 3).every(item => item.contextState === 'visible'));
	assert.equal(runtime.memories.read(memberId), mode === '局部冲突' ? '第二问' : mode === '低压缩回退' ? '首问' : '');
});

test('普通纠错按校准后 5% 和 8192 token 限制回放，合法备选仍按剩余窗口判断', async t => {
	// 窗口扩到 30 万时，默认保护范围会包含这里全部的已读内容。
	const { optimizer, build } = await calibratedSetup(t, 2, 74_000, 0);
	const invalid = { problems: ['无效编号'] };
	for (const window of [100_000, 300_000]) {
		const request = build(window);
		const limit = Math.min(window * 0.05, 8192);
		const small = [say('a'.repeat(4 * (limit / 2 - 100)))];
		const big = [say('a'.repeat(4 * (limit / 2 + 100)))];
		assert.equal(optimizer.retryInput(request, small, invalid)?.mode, 'full');
		const feedback = optimizer.retryInput(request, big, invalid)!;
		assert.equal(feedback.mode, 'feedback_only');
		assert.deepEqual(feedback.input.slice(0, -1), request.input);
		assert.equal(optimizer.retryInput(request, big, { problems: [] }, '压得过少')?.mode, 'full');
		const tokens = estimateTokens(feedback.input.slice(-1)) * 2;
		assert.equal(optimizer.retryInput({ ...request, retryBudget: tokens }, big, invalid), undefined);
		assert.equal(optimizer.retryInput({ ...request, retryBudget: tokens + 1 }, big, invalid)?.mode, 'feedback_only');
		assert.equal(optimizer.retryInput(request, small, invalid, undefined, window), undefined);
	}
});

test('重问按类别合并错误，保留完整纠正要求。工具调用过大时省略整轮回放', async t => {
	const { optimizer, build, memberId } = await calibratedSetup(t, 2, 74_000);
	const request = build(100_000);
	const id = [...request.groups.keys()][0]!;
	const hidden = [...request.numberGroups.keys()].filter(n => !request.groups.has(n));
	const many = proposal([
		{ op: 'prune', ids: [id] },
		{ op: 'prune', ids: [id, ...hidden.slice(0, 7), 90001, 90002, 90003, 90004, 90005] },
		{ op: 'prune', ids: [] }, { op: 'summarize', ids: [] }, { op: 'unknown' },
	]);
	const checked = optimizer.check(memberId, request, many);
	assert.ok(checked.problemCount! > 8);
	assert.equal(checked.problems.length, 6);
	assert.equal(checked.problems[0], compactionPrompt.problems.numberLimit(6, 5));
	assert.ok(checked.problems.some(line => line.includes('Nonexistent content numbers in summarize or prune operations (5): 90001, 90002, 90003, 90004, 90005')));
	assert.ok(checked.problems.some(line => line.includes('Operations missing valid content numbers: 2')));
	assert.ok(checked.problems.some(line => line.includes('Ineligible content numbers')));
	assert.ok(checked.problems.some(line => line.includes(compactionPrompt.problems.redundant(1))));
	assert.equal(optimizer.retryInput(request, many, checked)?.mode, 'feedback_only');
	const output = [think('rs_1'), sendCall('c1', { memberId: 'M_TEST', name: '测试' }, '过长'.repeat(10_000))];
	const retry = optimizer.retryInput(request, output, { problems: ['长'.repeat(4_000)] })!;
	assert.equal(retry.mode, 'feedback_only');
	assert.deepEqual(retry.input.slice(0, -1), request.input);
	const text = (retry.input.at(-1) as any).content[0].text;
	assert.ok(text.length <= 1_500 && text.endsWith(RETRY_TAIL));
});

test('英文任务按实际带入的分组数量说明范围，纯记忆错误只追加英文纠错指令', async t => {
	const { optimizer, build, memberId } = await calibratedSetup(t, 3, 78_200);
	for (const window of [100_000, 120_000]) {
		const request = build(window);
		const included = request.input.filter(item => (item as any).content?.[0]?.text?.startsWith('[content ')).length;
		const task = (request.input.at(-1) as any).content[0].text;
		assert.ok(task.includes(`includes ${included} numbered groups. ${request.groups.size} are eligible`));
		assert.equal(request.partialTokens !== undefined, window === 100_000);
		assert.match(task, /only top-level fields are the required arrays ops and memory/);
		assert.match(task, /at most 4 entries in memory/);
		assert.ok(!task.includes('A summary is memory'));
		const bad = proposal([], memoryEdits(589));
		const checked = optimizer.check(memberId, request, bad);
		const retry = optimizer.retryInput(request, bad, checked)!;
		assert.equal(retry.mode, 'context_only');
		assert.deepEqual(retry.input.slice(0, -1), request.input);
		assert.match((retry.input.at(-1) as any).content[0].text, /589 long-term memory edits.*summarize or prune.*"memory": \[\]/);
	}
});

for (const count of [5, 589]) {
	test(`普通纠错允许重新提出 4 项记忆，原始 ${count} 项记忆与压缩操作一起回放或一起省略`, async t => {
		let attempts = 0;
		const { runtime, memberId, records, model } = await beforeRequestSetup(t, (_, _i, req) => {
			if (!isCompaction(req)) return [];
			const ids = processable(req);
			if (++attempts === 1) return proposal([{ op: 'prune', ids: [ids[0]] }, { op: 'prune', ids: [99999] }], memoryEdits(count));
			return proposal([{ op: 'prune', ids: ids.slice(1, 14) }, { op: 'prune', ids: [ids[0], 99999] }], [
				{ op: 'memory_add', text: '初始' }, { op: 'memory_replace', old_text: '初始', new_text: '修订' },
				{ op: 'memory_add', text: '新增' }, { op: 'memory_replace', old_text: '修订', new_text: '定稿' },
			]);
		});
		assert.equal(attempts, 2);
		const [first, second] = model.requests.filter(isCompaction);
		const result = records()[0]!;
		const initial = result.requests[0]!;
		assert.equal(result.status, 'completed');
		assert.equal(initial.retryMode, count === 5 ? 'full' : 'feedback_only');
		assert.equal(initial.memorySkipped, true);
		assert.equal(result.requests[1]!.memorySkipped, undefined);
		assert.deepEqual(second!.input.slice(0, first!.input.length), first!.input);
		assert.deepEqual(second!.input.slice(first!.input.length, -1), count === 5 ? [say(initial.output!)] : []);
		const text = (second!.input.at(-1) as any).content[0].text;
		assert.match(text, /99999/);
		assert.ok(text.includes(`${count} proposed memory edits`));
		assert.match(text, /up to 4 additions or replacements/);
		assert.equal(text.includes('The previous output is omitted'), count === 589);
		assert.doesNotMatch(text, /Memory edits are disabled/);
		assert.equal(runtime.memories.read(memberId), '定稿\n新增');
		const entries = runtime.timeline.all(memberId);
		assert.equal(entries.filter(item => item.kind === 'memory_change').length, 1);
		assert.equal(entries.filter(item => item.contextState === 'pruned').length, 14);
		assert.equal(entries[0]!.contextState, 'pruned');
		assert.deepEqual(result.requests[1]!.numberCorrections, [{ kind: 'missing', number: 99999 }]);
		assert.deepEqual(result.requests[1]!.problems, []);
		assert.ok(result.requests[1]!.output!.includes('99999'));
	});
}

for (const mode of ['第二份记忆无效', '首份记忆无效后回退', '第二份记忆部分无效', '第二份可用'] as const) {
	test(`低压缩备选只按上下文操作选择，不拼接两份记忆：${mode}`, async t => {
		let attempts = 0;
		const { runtime, memberId, records } = await beforeRequestSetup(t, (_, _i, req) => {
			if (!isCompaction(req)) return [];
			const ids = processable(req);
			if (++attempts === 1) return proposal([{ op: 'prune', ids: ids.slice(0, 1) }],
				mode === '首份记忆无效后回退' || mode === '第二份可用' ? memoryEdits(5) : [{ op: 'memory_add', text: '首份' }]);
			const memory = [{ op: 'memory_add', text: '第二份' }];
			if (mode === '首份记忆无效后回退') return proposal([{ op: 'prune', ids: [99999] }], memory);
			return proposal([{ op: 'prune', ids: ids.slice(1, 15) }], mode === '第二份记忆无效' ? memoryEdits(5)
				: mode === '第二份记忆部分无效' ? [...memory, { op: 'memory_replace', old_text: '不存在', new_text: '' }] : memory);
		});
		const result = records()[0]!;
		const fallback = mode === '首份记忆无效后回退';
		assert.equal(attempts, 2);
		assert.equal(result.status, 'completed');
		assert.ok(result.requests[0]!.retryReason);
		assert.equal(result.appliedRequestId, result.requests[fallback ? 0 : 1]!.requestId);
		assert.equal(!!result.fallbackReason, fallback);
		assert.equal(!!result.lowReduction, fallback);
		assert.equal(runtime.memories.read(memberId), mode === '第二份可用' ? '第二份' : '');
		assert.equal(runtime.timeline.all(memberId).filter(it => it.contextState === 'pruned').length, fallback ? 1 : 14);
	});
}

test('额外顶层字段优先提示，旧式和双数组纯记忆都保留专用纠错和禁写保护', async t => {
	const { optimizer, memberId, build } = await calibratedSetup(t, 2, 74_000);
	const request = build(100_000);
	const memory = memoryEdits(5);
	for (const plan of [{ ops: [], memory, extra: true }, { ops: memory }, { ops: [], memory }]) {
		const output = [say(JSON.stringify(plan))];
		const checked = optimizer.check(memberId, request, output);
		assert.equal(checked.contextInvalid, true);
		assert.equal(checked.memoryOnly, 5);
		assert.match(checked.problems[0]!, 'extra' in plan ? /Return exactly two arrays, ops and memory/ : /No summarize or prune/);
		assert.match(checked.problems.at(-2)!, /5 long-term memory edits/);
		const retry = optimizer.retryInput(request, output, checked)!;
		assert.equal(retry.mode, 'context_only');
		assert.deepEqual(retry.input.slice(0, -1), request.input);
		assert.match((retry.input.at(-1) as any).content[0].text, /output is omitted.*top-level arrays ops and memory.*Do not modify long-term memory/);
	}
});

test('编号示例按首次出现去重，超过列前 30 个和剩余数量，错误按出现次数累计，结论不多算一次', async t => {
	const { optimizer, memberId, build } = await calibratedSetup(t, 2, 74_000);
	const request = build(100_000);
	for (const count of [1, 2, 29, 30, 31, 500]) {
		const numbers = Array.from({ length: count }, (_, i) => 99999 - i);
		const output = proposal([{ op: 'prune', ids: numbers }, { op: 'prune', ids: numbers.slice(0, 3) }]);
		const checked = optimizer.check(memberId, request, output);
		const occurrences = count + Math.min(3, count);
		assert.equal(checked.problemCount ?? checked.problems.length, occurrences);
		assert.deepEqual(checked.problems, [
			compactionPrompt.problems.numberLimit(occurrences, occurrences),
			`Nonexistent content numbers in summarize or prune operations (${count}): ${numbers.slice(0, 30).join(', ')}${count > 30 ? ` (${count - 30} more not shown)` : ''}`,
		]);
		const retry = optimizer.retryInput(request, output, checked)!;
		assert.ok((retry.input.at(-1) as any).content[0].text.includes(checked.problems[1]));
	}
});

test('三类长编号共同超过纠错预算时保留所有类型和计数，记录仍各列 30 个', async t => {
	const { optimizer, memberId, build } = await calibratedSetup(t, 2, 74_000);
	const original = build(100_000);
	const numbers = (start: number) => Array.from({ length: 37 }, (_, i) => start + i);
	const usable = numbers(1000000000000000);
	const protectedIds = numbers(2000000000000000);
	const missing = numbers(3000000000000000);
	const units = [...original.groups.values()][0]!;
	const request = { ...original, groups: new Map(usable.map(id => [id, units])), numberGroups: new Map([...usable, ...protectedIds].map(id => [id, id])) };
	const output = proposal([{ op: 'summarize', ids: usable, summary: '测试' }, { op: 'prune', ids: [...missing, ...protectedIds, ...usable] }], memoryEdits(5));
	const checked = optimizer.check(memberId, request, output);
	assert.equal(checked.problemCount, 112);
	assert.equal(checked.problems[0], compactionPrompt.problems.numberLimit(37, 37));
	for (const line of checked.problems.slice(1, 4)) assert.equal(line.match(/[0-9]{16}/g)!.length, 30);
	const retry = optimizer.retryInput(request, output, checked)!;
	const text: string = (retry.input.at(-1) as any).content[0].text;
	assert.ok(text.length <= 1500 && text.endsWith(compactionPrompt.retryTail));
	for (const kind of ['notExist', 'notProcessable', 'duplicated'] as const) assert.ok(text.includes(compactionPrompt.problems[kind](37)));
	assert.ok(text.includes(compactionPrompt.problems.memoryLimit(5, 4)));
	assert.ok(text.includes(compactionPrompt.retryMemory(4)));
});

test('校验后记忆被用户改过，应用时替换失败，前面能执行的新增也不写，记录展示跳过原因', async t => {
	// 预留足够可处理的历史，一次删除就降到七成以下，避免启动另一次运行结束整理。
	const { runtime, memberId, model, optimizer } = await calibratedSetup(t, 1, 74_000, 0);
	runtime.memories.write(memberId, '原有内容', true);
	const verify = optimizer.verifyKeywords.bind(optimizer);
	const checkedLengths: number[] = [];
	t.mock.method(optimizer, 'verifyKeywords', async (...args: Parameters<typeof verify>) => {
		const checked = await verify(...args);
		checkedLengths.push(checked.memory.length);
		runtime.memories.write(memberId, '用户刚刚写入', true);
		return checked;
	});
	model.script = (_, _i, req) => isCompaction(req) ? proposal([{ op: 'prune', ids: processable(req) }], [
		{ op: 'memory_add', text: '不可单独生效' }, { op: 'memory_replace', old_text: '原有内容', new_text: '替换' },
	]) : [];
	runtime.runs.resume(memberId);
	await runtime.runs.idle();
	const items = runtime.timeline.all(memberId);
	assert.deepEqual(checkedLengths, [2]);
	assert.equal(items.filter(item => item.kind === 'optimization').length, 1);
	const result = items.find(item => item.kind === 'optimization')!.optimization;
	assert.equal(result.status, 'completed');
	assert.equal(result.requests.length, 1);
	assert.equal(result.requests[0]!.memorySkipped, true);
	assert.match(result.requests[0]!.problems[0]!, /Memory edit 2.*not found/);
	assert.doesNotMatch(result.requests[0]!.problems[0]!, /用户刚刚写入|不可单独生效/);
	assert.equal(runtime.memories.read(memberId), '用户刚刚写入');
	assert.ok(items.some(item => item.kind === 'pruning'));
	assert.ok(!items.some(item => item.kind === 'memory_change'));
});

test('整理期间用户清空记忆，跳过仍然可以执行的旧新增方案', async t => {
	const { runtime, memberId, model } = await calibratedSetup(t, 1, 74_000, 0);
	runtime.memories.write(memberId, '要清除的旧内容', true);
	model.script = (_, _i, request) => {
		if (!isCompaction(request)) return [];
		runtime.memories.write(memberId, '', true);
		return proposal([{ op: 'prune', ids: processable(request) }], [{ op: 'memory_add', text: '来自旧上下文的内容' }]);
	};
	runtime.runs.resume(memberId);
	await runtime.runs.idle();
	const items = runtime.timeline.all(memberId);
	const result = items.find(item => item.kind === 'optimization')?.optimization;
	assert.equal(result?.status, 'completed');
	assert.equal(result?.requests[0]?.memorySkipped, true);
	assert.match(result?.requests[0]?.problems[0] ?? '', /memory changed after this request/);
	assert.equal(runtime.memories.read(memberId), '');
	assert.ok(!items.some(item => item.kind === 'memory_change'));
});
