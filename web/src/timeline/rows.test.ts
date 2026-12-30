import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IModelOutputItem, IOptimizationRequestRecord, TimelineEntry } from '../api/types.ts';
import { buildRows, LIVE_KEY, liveProcessKey, liveOptimizationBlocks, messageText, opsText, proposalOps, reasoningText, reuseRows, type Row } from './rows.ts';

let nextId = 1;

function output(requestId: number, item: IModelOutputItem, contextState: 'visible' | 'unreturned' = 'visible'): TimelineEntry {
	const itemId = nextId++;
	return { kind: 'model_output', itemId, contentNumber: itemId, requestId, runId: 1, output: item, wakes: false, contextState, summaryItemId: null, createdAt: itemId };
}

const think = (text: string): IModelOutputItem => ({ type: 'reasoning', summary: [{ type: 'summary_text', text }] });
const say = (text: string): IModelOutputItem => ({ type: 'message', role: 'assistant', content: text ? [{ type: 'output_text', text }] : [] });
const call = (callId: string): IModelOutputItem => ({ type: 'function_call', call_id: callId, name: 'shell', arguments: '{"command":"ls"}' });

/** 每一行写成「种类/状态」，过程写出里面的每一步。 */
function shape(rows: readonly Row[]): string[] {
	return rows.map(row => row.kind === 'process'
		? `process: ${row.steps.map(step => step.kind === 'call' ? 'call' : `${step.kind}/${step.state}`).join(', ')}`
		: row.kind);
}

test('没有实际产出的一轮（运行时记成 unreturned）：思考、其他输出照常显示，什么都没有时写一步空回复；有产出的一轮照常', () => {
	const entries = [
		output(1, think('先看看')), output(1, call('c1')),
		output(2, think('不用再说了'), 'unreturned'), output(2, say(''), 'unreturned'),
		output(3, say(''), 'unreturned'),
		output(4, { type: 'custom_tool_call', name: 'x' }, 'unreturned'),
		output(5, think('回答')), output(5, say('好的')),
	];
	assert.deepEqual(shape(buildRows(entries, [], true)), [
		'process: thinking/visible, call, thinking/unreturned, empty/unreturned, other/unreturned, thinking/visible',
		'output',
	]);
});

test('等待、无摘要的思考和纯正文不建空过程；流式思考可展开，已有过程复用原行', () => {
	const [answer, process] = buildRows([output(1, say('答复')), output(2, call('c1'))], [], true);
	assert.equal(liveProcessKey(undefined, true, undefined), undefined);
	assert.equal(liveProcessKey(answer, true, undefined), undefined);
	assert.equal(liveProcessKey(answer, true, 2), LIVE_KEY);
	assert.equal(liveProcessKey(process, true, undefined), process!.key);
	assert.equal(liveProcessKey(process, true, 3), process!.key);
	assert.equal(liveProcessKey(process, false, undefined), undefined);
});

test('拒绝原因按正文显示，混合的文字和拒绝段按原顺序展示', () => {
	const refusal = { type: 'refusal', refusal: '无法执行' };
	const answer = { type: 'message', role: 'assistant', content: [refusal] };
	assert.deepEqual(shape(buildRows([output(1, answer)], [], true)), ['output']);
	assert.equal(messageText(answer), '无法执行');
	assert.equal(messageText({ ...answer, content: [{ type: 'output_text', text: '说明。' }, refusal] }), '说明。无法执行');
});

function entry(fields: Record<string, unknown>): TimelineEntry {
	const itemId = nextId++;
	return { itemId, contentNumber: itemId, wakes: false, contextState: 'visible', summaryItemId: null, createdAt: itemId, ...fields } as unknown as TimelineEntry;
}

const counts = { summaries: 0, messages: 1, thinking: 0, outputs: 0, calls: 0, events: 0 };
const record = () => entry({ kind: 'optimization', optimization: { trigger: 'manual', status: 'completed', error: null, startedAt: 0, endedAt: 0, estimate: { before: 2, after: 1 }, requests: [] } });
const memory = () => entry({ kind: 'memory_change', change: { operations: [], length: 0 } });
const summary = () => entry({ kind: 'summary', summary: { text: '摘要', anchorContentNumber: 1, startTime: 0, endTime: 0, rangeText: '', counts } });
const pruning = () => entry({ kind: 'pruning', pruning: { counts } });
const plan = () => entry({ kind: 'plan', plan: { items: [{ text: '订会议室', status: 'pending' }] } });

test('压缩记录带着紧跟在后面的卡片；前面没有记录的卡片、隔开了的卡片单独一行；只压缩的运行不画分隔线，出错的也不画', () => {
	const entries = [summary(), pruning(), plan(), record(), memory(), summary(), summary(), pruning(), plan(), output(9, say('好')), summary(), record(), record()];
	const rows = buildRows(entries, [
		{ runId: 1, kind: 'optimization', status: 'failed', endedAt: 1000 },
		{ runId: 2, kind: 'response', status: 'completed', endedAt: 1000 },
	] as never, true);
	assert.deepEqual(rows.map(row => row.kind === 'optimization' ? `optimization: ${row.cards.map(card => card.kind).join(', ')}` : row.kind === 'entry' ? row.entry.kind : row.kind), [
		'summary', 'pruning', 'plan',
		'optimization: memory_change, summary, summary, pruning, plan',
		'output', 'summary',
		'optimization: ', 'optimization: ',
		'run',
	]);
});

test('异常重启时给未完成的整理显示只读入口，正常整理仍只有卡片', () => {
	const entries = [record()];
	const runs = [
		{ runId: 1, kind: 'optimization', status: 'completed', endedAt: 1000 },
		{ runId: 2, kind: 'optimization', status: 'stopped', recoveredOptimization: true, endedAt: 1001 },
		{ runId: 3, kind: 'response', status: 'stopped', recoveredOptimization: true, endedAt: 1002 },
	] as never;
	const rows = buildRows(entries, runs, true);
	assert.deepEqual(rows.map(row => row.kind === 'run' ? row.run.runId : row.kind), ['optimization', 2, 3]);
});

test('重新排行时内容没变的行沿用上一次的对象；调用有了结果的那段过程和新增的行是新的', () => {
	const first = output(1, think('先看看'));
	const pending = output(1, call('c1'));
	const message = entry({ kind: 'user_input', input: { text: '你好', attachments: [] } });
	const before = buildRows([message, first, pending], [], true);
	const result = entry({ kind: 'tool_result', requestId: 1, runId: 1, result: { callId: 'c1', name: 'shell', output: 'ok', isError: false } });
	const reply = output(2, say('好的'));
	const after = reuseRows(before, buildRows([message, first, pending, result, reply], [], true));
	assert.deepEqual(after.map((row, index) => row === before[index]), [true, false, false]);
	assert.equal(reuseRows(after, buildRows([message, first, pending, result, reply], [], true)).every((row, index) => row === after[index]), true);
});

test('思考的文字：摘要优先，没有摘要时用 content 里的原文，不管每段标的是什么 type', () => {
	assert.equal(reasoningText({ type: 'reasoning', summary: [{ type: 'summary_text', text: '摘要' }], content: [{ type: 'reasoning_text', text: '原文' }] }), '摘要');
	assert.equal(reasoningText({ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: '原文' }] }), '原文');
	// 有的服务（如 gitee 上的 DeepSeek）把原文放在 content 里却标成 summary_text。
	assert.equal(reasoningText({ type: 'reasoning', summary: [], content: [{ type: 'summary_text', text: '原文' }] }), '原文');
	assert.equal(reasoningText({ type: 'reasoning', summary: [], encrypted_content: 'x' }), '');
});

test('进行中的压缩显示哪些块：已完成的请求按先后，加上正在生成思考的那一次；这次请求已经完成、记录推下来了，就不再画它的流式思考', () => {
	const record = (requestId: number): IOptimizationRequestRecord => ({
		requestId, reasoning: `思考${requestId}`, output: '{"ops":[]}', problems: [], retries: [], inputTokens: null, cachedTokens: null, outputTokens: null,
	});
	/** 每块写成「第几次/已完成的请求/流式思考/整份没执行」。 */
	const shape = (request: 1 | 2 | null, requests: readonly IOptimizationRequestRecord[], streamRequestId: number | undefined) =>
		liveOptimizationBlocks(request, requests, streamRequestId).map(block => [block.number, block.done?.requestId, block.streamRequestId, block.rejected]);

	// 还没开始发请求：什么都不画。
	assert.deepEqual(shape(null, [], undefined), []);
	// 第 1 次请求生成中：只有流式思考。
	assert.deepEqual(shape(1, [], 11), [[1, undefined, 11, false]]);
	// 第 1 次不合规、正在重新请求：第 1 次已完成的经过（整份没执行）和第 2 次的流式思考都在。
	assert.deepEqual(shape(2, [record(11)], 12), [[1, 11, undefined, true], [2, undefined, 12, false]]);
	// 第 2 次也完成了、正在核对关键词：不再画它的流式思考，否则同一段思考出现两遍；它自己的不合规只写「不合规」，不说跳过。
	assert.deepEqual(shape(2, [record(11), record(12)], 12), [[1, 11, undefined, true], [2, 12, undefined, false]]);
	// 没有流式思考（模型没输出思考，或重连后流已清空）：只画已完成的请求。
	assert.deepEqual(shape(2, [record(11)], undefined), [[1, 11, undefined, true]]);
	// 第 1 次完成、正在核对关键词：单次请求也会重复，一样不再画流式思考。
	assert.deepEqual(shape(1, [record(11)], 11), [[1, 11, undefined, false]]);
	// 活动里还没写第几次请求、也没有已完成的请求，但已经有流式思考：按第 1 次算。
	assert.deepEqual(shape(null, [], 11), [[1, undefined, 11, false]]);
	// 活动里还没写第几次请求、已有完成的请求：流式块是下一次，已完成的都算「后面还有请求」，和流式块的编号口径一致。
	assert.deepEqual(shape(null, [record(11)], 12), [[1, 11, undefined, true], [2, undefined, 12, false]]);
});


test('时间线分别统计新方案的两个数组和旧方案的混合数组，原始输出不改写', () => {
	const context = [{ op: 'summarize' }, { op: 'prune' }];
	const memory = [{ op: 'memory_add' }, { op: 'memory_replace' }];
	const label = (plan: unknown) => opsText(proposalOps(JSON.stringify(plan))!);
	assert.equal(label({ ops: context, memory }), '摘要 1 条 · 删除 1 处 · 记忆 2 处');
	assert.equal(label({ ops: [...context, ...memory] }), '摘要 1 条 · 删除 1 处 · 记忆 2 处');
	assert.equal(label({ ops: [], memory: Array(660).fill(memory[0]) }), '摘要 0 条 · 删除 0 处 · 记忆 660 处');
	assert.equal(label({ ops: Array(589).fill(memory[0]) }), '摘要 0 条 · 删除 0 处 · 记忆 589 处');
	assert.equal(label({ ops: [null, { op: 'unknown' }], memory: [] }), '摘要 0 条 · 删除 0 处 · 记忆 0 处 · 其他 2 项');
	for (const invalid of ['{', 'null', '{"ops":{},"memory":[]}', '{"ops":[],"memory":null}']) assert.equal(proposalOps(invalid), undefined);
});
