import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { targetStep } from '../chat/activityStep.ts';
import { reconnected, subscribeEvents } from './events.ts';
import { queryKeys } from './keys.ts';
import { clearStreams, useStreams } from './member.ts';
import { fetchMemberStates } from './memberStates.ts';
import type { IMemberActivity, IMemberState } from './types.ts';

test('重连：有游标时校正成员状态、下载进度和执行中的输出，其余靠补发；无游标时全部重新拉取', () => {
	const queryClient = new QueryClient();
	const keys = [queryKeys.portableGit, queryKeys.callOutput(1, 'C_A'), queryKeys.members, queryKeys.timeline('M_A'), queryKeys.contextPreview('M_A'), queryKeys.memberStates];
	for (const key of keys) queryClient.setQueryData(key, 1);
	const invalidated = () => keys.map(key => queryClient.getQueryState(key)!.isInvalidated);
	useStreams.setState({ streams: { M_A: { runId: 1, requestId: 1, attempt: 1, reasoning: '想', text: '', hasText: false, hasReasoning: true, optimizingSince: null } } });

	reconnected(queryClient, true);
	assert.deepEqual(invalidated(), [true, true, false, false, false, true]);
	assert.deepEqual(useStreams.getState().streams, {});

	reconnected(queryClient, false);
	// 上下文预览是固定快照，重连补不回来也不重新取；只有整页刷新或预览里的刷新按钮会更新。
	assert.deepEqual(invalidated(), [true, true, true, true, false, true]);
});

const memberId = 'M_A';
const key = queryKeys.memberStates;
const activity = (runId: number, kind: 'response' | 'optimization' = 'response') => ({
	run: { runId, kind }, runStartedAt: runId * 100, since: runId * 100, phase: kind === 'response' ? 'model' : 'optimizing',
} as IMemberActivity);
const running: IMemberState = {
	memberId, status: 'running', state: 'running', activity: activity(1), error: null, scheduledRetry: null,
	retry: { runId: null, canRetry: false, canSchedule: false, problem: null },
};
const idle: IMemberState = { ...running, state: 'quiescent', status: 'idle', activity: null };
const stopped = { state: 'quiescent', status: 'idle', phase: null, run: false, checkedAt: 150 };

/** 使用真实事件订阅和共享查询，只有事件源和 HTTP 响应是假的。 */
function setup(t: TestContext, initial: IMemberState | null = running) {
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	if (initial) client.setQueryData(key, new Map([[memberId, initial]]));
	const globals = globalThis as { EventSource?: unknown; window?: unknown };
	const previous = { EventSource: globals.EventSource, window: globals.window };
	let source: EventTarget;
	globals.EventSource = class extends EventTarget {
		constructor() { super(); source = this; }
		close() {}
	};
	globals.window = globalThis;
	const close = subscribeEvents(client);
	t.after(() => { close(); client.clear(); Object.assign(globals, previous); });
	const send = (type: string, data: object) => source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ type, memberId, ...data }) }));
	const current = () => client.getQueryData<Map<string, IMemberState>>(key)?.get(memberId);
	return { client, current, send };
}

test('请求活动经过共享查询切换状态，重试和丢弃清掉未展示的增量，不额外发起查询', t => {
	const { current, send } = setup(t);
	t.after(clearStreams);
	const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('不应发起查询'); });
	const request = { requestId: 7, attempt: 1 };
	const report = (fields: Partial<IMemberActivity>) => send('member.activity', { activity: { ...activity(1), request, output: null, ...fields } });
	const status = () => targetStep(current()!, new Map()).verb;
	report({});
	assert.equal(status(), '等待响应');
	report({ request: { ...request, streaming: true }, output: { type: 'reasoning' } });
	assert.equal(status(), '思考中');
	send('run.delta', { runId: 1, ...request, kind: 'reasoning', delta: '初稿' });
	report({ request: { ...request, retry: { at: 16000, maxRetries: 2, category: 'timeout' } } });
	assert.equal(status(), '等待重试');
	assert.equal(useStreams.getState().streams[memberId], undefined);
	const next = { ...request, attempt: 2 };
	report({ request: next });
	assert.equal(status(), '第 1 次重试');
	report({ request: { ...next, streaming: true }, output: { type: 'text' } });
	assert.equal(status(), '输出中');
	send('run.delta', { runId: 1, ...next, kind: 'text', delta: '回答' });
	report({ request: { ...next, discard: true } });
	assert.equal(useStreams.getState().streams[memberId], undefined);
	assert.equal(fetch.mock.callCount(), 0);
});

test('运行结束时成员状态刷新失败，空闲快照仍让时间线和成员列表同时停止显示运行中', async t => {
	const { client, current, send } = setup(t);
	const observer = new QueryObserver(client, { queryKey: key, queryFn: async () => { throw new Error('连接断开'); } });
	t.after(observer.subscribe(() => {}));
	send('member.activity', { activity: null });
	send('run.changed', { runId: 1 });
	send('work.changed', { work: stopped });
	assert.deepEqual(current(), idle);
	await client.getQueryCache().find({ queryKey: key })!.promise?.catch(() => {});
	assert.equal(observer.getCurrentResult().isError, true);
	assert.deepEqual(current(), idle);
});

test('没人订阅时收到结束和工作快照，局部更新不吞掉重取标记，再次打开能取得失败详情', async t => {
	const { client, current, send } = setup(t);
	send('run.changed', { runId: 1 });
	send('work.changed', { work: { ...stopped, status: 'failed' } });
	assert.equal(current()?.status, 'failed');
	assert.equal(current()?.activity, null);
	assert.equal(client.getQueryState(key)?.isInvalidated, true);
	const failed = { ...idle, status: 'failed', error: '请求失败', issue: { code: 'sdk_stopped' } };
	const observer = new QueryObserver(client, { queryKey: key, queryFn: async () => new Map([[memberId, failed]]) });
	t.after(observer.subscribe(() => {}));
	await client.getQueryCache().find({ queryKey: key })!.promise;
	assert.deepEqual(current(), failed);
});

test('没有运行不等于彻底空闲：有后台任务、暂停积压和中断时也不能遗留旧活动', t => {
	const { current, send } = setup(t);
	for (const [state, status] of [['waiting_tasks', 'idle'], ['pending', 'paused'], ['pending', 'interrupted']] as const) {
		send('member.activity', { activity: activity(1) });
		send('work.changed', { work: { ...stopped, state, status } });
		assert.deepEqual([current()?.state, current()?.status, current()?.activity], [state, status, null]);
	}
});

function holdSnapshot(t: TestContext, client: QueryClient) {
	const gate = Promise.withResolvers<Response>();
	t.mock.method(globalThis, 'fetch', () => gate.promise);
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates, enabled: false });
	t.after(observer.subscribe(() => {}));
	const request = observer.refetch({ throwOnError: true });
	return async (...states: IMemberState[]) => {
		gate.resolve(Response.json({ states }));
		await request;
	};
}

for (const first of [true, false]) {
	test(`${first ? '首查' : '刷新'}期间运行已结束，迟到的运行中快照不覆盖结束事件，其他成员仍取自响应`, async t => {
		const { client, current, send } = setup(t, first ? null : running);
		const respond = holdSnapshot(t, client);
		send('member.activity', { activity: null });
		send('work.changed', { work: stopped });
		await respond(running, { ...running, memberId: 'M_B' });
		assert.deepEqual(current(), idle);
		assert.equal(client.getQueryData<Map<string, IMemberState>>(key)?.get('M_B')?.status, 'running');
	});
}

test('刷新途中关闭最后一个视图，结束状态不回滚，再次打开仍可获取停止详情', async t => {
	const { client, current, send } = setup(t);
	const gate = Promise.withResolvers<Response>();
	t.mock.method(globalThis, 'fetch', () => gate.promise);
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
	const unwatch = observer.subscribe(() => {});
	send('run.changed', { runId: 1 });
	send('work.changed', { work: { ...stopped, status: 'interrupted' } });
	unwatch();
	assert.equal(current()?.status, 'interrupted');
	assert.equal(client.getQueryState(key)?.isInvalidated, true);
	const details = { ...idle, status: 'interrupted', error: '运行中断' };
	t.after(observer.subscribe(() => {}));
	gate.resolve(Response.json({ states: [details] }));
	await client.getQueryCache().find({ queryKey: key })!.promise;
	assert.deepEqual(current(), details);
});

test('刷新期间每次活动变化只通知一次，不重发整表或丢掉失效标记', async t => {
	const { client, current, send } = setup(t);
	const gate = Promise.withResolvers<Response>();
	const request = t.mock.method(globalThis, 'fetch', () => gate.promise);
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
	let notices = 0;
	t.after(observer.subscribe(() => { notices++; }));
	const refresh = client.invalidateQueries({ queryKey: key });
	const before = notices;
	for (let i = 1; i <= 100; i++) send('member.activity', { activity: { ...activity(1), since: 100 + i } });
	assert.equal(notices - before, 100);
	assert.equal(client.getQueryState(key)?.isInvalidated, true);
	gate.resolve(Response.json({ states: [running] }));
	await refresh;
	assert.equal(current()?.activity?.since, 200);
	assert.equal(request.mock.callCount(), 1);
});

test('50 个成员同时结束，首查期间的变化按成员合并，整表只补取一次', async t => {
	const { client, send } = setup(t, null);
	const old = Promise.withResolvers<Response>();
	const members = Array.from({ length: 50 }, (_, i) => ({ ...running, memberId: `M_${i}` }));
	let requests = 0;
	t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? old.promise : Response.json({ states: members.map(s => ({ ...idle, memberId: s.memberId })) }));
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
	t.after(observer.subscribe(() => {}));
	for (const { memberId } of members) {
		send('member.activity', { memberId, activity: null });
		send('run.changed', { memberId, runId: 1 });
		send('work.changed', { memberId, work: stopped });
	}
	assert.equal(requests, 1);
	old.resolve(Response.json({ states: members }));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(requests, 2);
	const result = observer.getCurrentResult().data!;
	assert.equal(result.size, members.length);
	for (const state of result.values()) assert.deepEqual([state.status, state.activity], ['idle', null]);
});

test('最后一个视图离开后断线重连：旧请求失效，重新打开才补查，不回滚已收到的活动', async t => {
	const { client, current, send } = setup(t);
	const old = Promise.withResolvers<Response>();
	let requests = 0;
	t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? old.promise : Response.json({ states: [idle] }));
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
	const unwatch = observer.subscribe(() => {});
	const before = client.invalidateQueries({ queryKey: key });
	send('member.activity', { activity: activity(2) });
	unwatch();
	reconnected(client, true);
	old.resolve(Response.json({ states: [running] }));
	await before;
	assert.equal(requests, 1);
	assert.equal(current()?.activity?.run.runId, 2);
	assert.equal(client.getQueryState(key)?.isInvalidated, true);
	t.after(observer.subscribe(() => {}));
	await client.getQueryCache().find({ queryKey: key })!.promise;
	assert.equal(requests, 2);
	assert.deepEqual(current(), idle);
});

test('有变化等待补查时，挂起的旧请求不一直占住查询；没有后续变化就不再请求', async t => {
	const { client, current, send } = setup(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const old = Promise.withResolvers<Response>();
	let requests = 0;
	let signal: AbortSignal | null | undefined;
	t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
		if (++requests > 1) return Response.json({ states: [idle] });
		signal = options.signal;
		return old.promise;
	});
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
	t.after(observer.subscribe(() => {}));
	const before = client.invalidateQueries({ queryKey: key });
	send('run.changed', { runId: 1 });
	send('work.changed', { work: stopped });
	assert.equal(requests, 1);
	assert.deepEqual(current(), idle);
	t.mock.timers.tick(3000);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(signal?.aborted, true);
	assert.equal(requests, 2);
	old.resolve(Response.json({ states: [running] }));
	await before;
	t.mock.timers.tick(60000);
	assert.equal(requests, 2);
	assert.deepEqual(current(), idle);
});

for (const resumed of [true, false]) {
	test(`断线期间结束，重连${resumed ? '有' : '无'}游标时均不能复用断开前未完成的首次查询`, async t => {
		const { client, current } = setup(t, null);
		const old = Promise.withResolvers<Response>();
		let calls = 0;
		t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? old.promise : Response.json({ states: [idle] }));
		const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
		t.after(observer.subscribe(() => {}));
		reconnected(client, resumed);
		await new Promise(resolve => setImmediate(resolve));
		old.resolve(Response.json({ states: [running] }));
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(calls, 2);
		assert.deepEqual(current(), idle);
	});
}

for (const kind of ['response', 'optimization'] as const) {
	test(`上一轮结束后立即开始 ${kind}，旧查询和补发的旧空闲事件不清掉新一轮`, async t => {
		const { client, current, send } = setup(t);
		const respond = holdSnapshot(t, client);
		send('member.activity', { activity: null });
		assert.equal(current()?.status, 'idle');
		send('work.changed', { work: stopped });
		send('member.activity', { activity: activity(2, kind) });
		await respond(idle);
		send('work.changed', { work: stopped });
		assert.equal(current()?.status, 'running');
		assert.equal(current()?.state, kind === 'optimization' ? 'optimizing' : 'running');
		assert.deepEqual(current()?.activity, activity(2, kind));
	});
}

test('HTTP 已看到下一轮，旧运行的空活动和停止快照不能结束它', async t => {
	const { client, current, send } = setup(t);
	const respond = holdSnapshot(t, client);
	send('member.activity', { activity: null });
	send('work.changed', { work: stopped });
	const next = { ...running, activity: activity(2) };
	await respond(next);
	assert.deepEqual(current(), next);
});

test('HTTP 已看到等待审批，较早的工作快照和同轮模型活动不能将它改回思考', async t => {
	const { client, current, send } = setup(t);
	const respond = holdSnapshot(t, client);
	send('work.changed', { work: { run: true, status: 'running', state: 'running', phase: 'model', checkedAt: 120 } });
	send('member.activity', { activity: activity(1) });
	const waiting = { ...running, status: 'waiting_approval' as const, activity: { ...activity(1), phase: 'tools' as const, since: 155 } };
	await respond(waiting);
	assert.deepEqual(current(), waiting);
});

test('重连紧接 resync，只校正一次成员状态，不重复请求', async t => {
	const { client, send, current } = setup(t);
	const gate = Promise.withResolvers<Response>();
	const request = t.mock.method(globalThis, 'fetch', () => gate.promise);
	const observer = new QueryObserver(client, { queryKey: key, queryFn: fetchMemberStates });
	t.after(observer.subscribe(() => {}));
	reconnected(client, true);
	send('resync', {});
	gate.resolve(Response.json({ states: [idle] }));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(request.mock.callCount(), 1);
	assert.deepEqual(current(), idle);
});

test('沙箱初始化和就绪沿用同一步，整表刷新不回滚状态，其他调用及审批状态不受影响', async t => {
	const { client, current, send } = setup(t);
	const call = { callId: 'c1', name: 'shell', args: { command: 'echo 1' } };
	const other = { ...call, callId: 'c2' };
	const tools = { ...activity(1), phase: 'tools' as const, calls: [call, other] };
	const pending = { ...tools, calls: [{ ...call, sandboxInitializing: true as const }, other] };
	send('member.activity', { activity: tools });
	const respond = holdSnapshot(t, client);
	send('member.activity', { activity: pending });
	assert.deepEqual(current()?.activity, pending);
	send('member.activity', { activity: tools });
	await respond({ ...running, activity: pending });
	assert.deepEqual(current()?.activity, tools);
	send('work.changed', { work: { ...stopped, run: true, status: 'running', state: 'running', phase: 'waiting_approval' } });
	send('member.activity', { activity: pending });
	assert.equal(current()?.status, 'waiting_approval');
});

test('审批中仍显示等待，暂停时手动整理按运行中显示，整理完恢复已暂停', t => {
	const { current, send } = setup(t);
	send('work.changed', { work: { ...stopped, run: true, status: 'running', state: 'running', phase: 'waiting_approval' } });
	send('member.activity', { activity: { ...activity(1), phase: 'tools' } });
	assert.equal(current()?.status, 'waiting_approval');
	send('member.activity', { activity: null });
	send('work.changed', { work: { ...stopped, status: 'paused' } });
	send('member.activity', { activity: activity(2, 'optimization') });
	send('work.changed', { work: { run: true, status: 'paused', state: 'optimizing', phase: 'optimizing', checkedAt: 210 } });
	assert.equal(current()?.status, 'running');
	assert.equal(current()?.activity?.phase, 'optimizing');
	send('work.changed', { work: { ...stopped, status: 'paused', checkedAt: 220 } });
	assert.deepEqual(current(), { ...idle, status: 'paused' });
});

test('完整查询先到：空活动和同一失败快照不抹掉错误详情和重试资格，新运行不继承它们', t => {
	const failed: IMemberState = { ...idle, status: 'failed', error: '网络错误', issue: { category: 'network' }, retryAfterAt: 200,
		retry: { runId: 1, canRetry: true, canSchedule: true, problem: null } };
	const { current, send } = setup(t, failed);
	send('member.activity', { activity: null });
	send('work.changed', { work: { ...stopped, status: 'failed' } });
	assert.deepEqual(current(), failed);
	send('member.activity', { activity: activity(2) });
	assert.equal(current()?.status, 'running');
	assert.deepEqual([current()?.error, current()?.issue, current()?.retryAfterAt], [null, undefined, undefined]);
	assert.equal(current()?.retry.canRetry, false);
	assert.equal(current()?.retry.canSchedule, false);
});
