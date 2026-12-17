import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { runtimeDirectories } from '../dataDirectory.ts';
import { ModelConfig } from '../models/config.ts';
import { ModelError, type IModelClient, type IModelRequest, type IModelResponse } from '../models/client.ts';
import { Runtime, type IRuntimeOptions } from '../runtime.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';
import type { ITool } from '../tools/tools.ts';
import { chinesePrompts, addAi, temporaryDirectory, testModels } from '../testing.ts';
import { DEFAULT_QUIET_MS, type IWorkSnapshot } from './work.ts';

/** 假的模型：按脚本返回输出，第一次请求可以拦住不放（用来观察「正在跑」）。 */
class FakeModel implements IModelClient {
	readonly requests: IModelRequest[] = [];
	script: (index: number) => IModelOutputItem[] = () => [];
	blocked: Promise<void> | undefined;
	release: () => void = () => undefined;

	async respond(request: IModelRequest): Promise<IModelResponse> {
		const index = this.requests.length;
		this.requests.push(request);
		await this.blocked;
		return { output: this.script(index), usage: undefined };
	}

	/** 拦住下一次（以及之后所有）请求，直到 release()。 */
	hold(): void {
		this.blocked = new Promise<void>(resolve => this.release = () => {
			this.blocked = undefined;
			resolve();
		});
	}
}

function say(text: string): IModelOutputItem {
	return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
}

function call(callId: string, name: string, args: unknown = {}): IModelOutputItem {
	return { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) };
}

/** 测试用的运行时：真实时钟，内存数据库，目录放临时目录里。 */
function setup(t: TestContext, model: FakeModel, options: Partial<IRuntimeOptions> = {}) {
	const directory = chinesePrompts(temporaryDirectory(t));
	const directories = runtimeDirectories(directory);
	const runtime = new Runtime(':memory:', { dataDirectory: directory, ...directories, models: testModels([{ model: 'fake' }]), modelClient: model, portableGitDirectory: null, ...options });
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const send = (text: string) => runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, text);
	/** 记下这个成员的每次 work.changed（按先后）。 */
	const changes: IWorkSnapshot[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type === 'work.changed' && event.memberId === ai.memberId) changes.push(event.work);
	});
	// 先看一眼：把初始的 quiescent 记下来（version 0），后面 state 每变一次 version 加一。
	runtime.work.snapshot(ai.memberId);
	return { runtime, human, ai, send, changes };
}

test('没在干活就是 quiescent（彻底空闲）；定时提醒不算工作', async t => {
	const model = new FakeModel();
	const { runtime, ai } = setup(t, model);
	await t.test('刚建好的成员', () => {
		const work = runtime.work.snapshot(ai.memberId);
		assert.deepEqual([work.state, work.quiescent, work.settled, work.busy, work.run, work.pendingWake, work.runningTasks], ['quiescent', true, true, false, false, false, 0]);
		assert.equal(work.phase, null);
		assert.equal(work.stopReason, null);
	});
	await t.test('排了未来的定时也不算在工作', () => {
		runtime.reminders.add(ai.memberId, { delay_seconds: 3600, note: '一小时后提醒我' });
		const work = runtime.work.snapshot(ai.memberId);
		assert.equal(work.busy, false);
		assert.equal(work.settled, true);
		assert.equal(work.state, 'quiescent');
	});
	await runtime.close();
});

test('运行期间是 running（phase model），结束就是 quiescent，不用等静默窗口；quietMs 传了才等', async t => {
	const model = new FakeModel();
	const { runtime, ai, send, changes } = setup(t, model);
	model.hold();
	model.script = () => [say('做完了')];
	runtime.runs.start();
	send('做点事');
	await until(() => model.requests.length === 1);

	const whileRunning = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([whileRunning.state, whileRunning.phase, whileRunning.busy, whileRunning.quiescent, whileRunning.settled], ['running', 'model', true, false, false]);

	model.release();
	await runtime.runs.idle();
	// 运行一结束、没有别的活，就是彻底空闲：没有静默窗口。
	const justFinished = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([justFinished.state, justFinished.phase, justFinished.busy, justFinished.quiescent, justFinished.settled], ['quiescent', null, false, true, true]);
	// 等的人也在 state 变的那一刻就回去了（不用再等 2 秒）。
	await until(() => changes.length >= 2);
	assert.deepEqual(changes.map(item => item.state), ['running', 'quiescent']);
	assert.ok(changes[1]!.version > changes[0]!.version, 'state 变了 version 要加一');

	// quietMs 留给老的调用：要进入空闲之后再等这么久。
	const settled = await runtime.work.wait(ai.memberId, { quietMs: 30, timeoutMs: 5_000 });
	assert.equal(settled.settled, true);
	assert.ok(settled.quietMs >= 30);
	assert.equal(runtime.work.waiting, 0, '等到了就别再占着定时器');
	await runtime.close();
});

test('后台任务结束、成员被唤醒的那一瞬间不能算 quiescent', async t => {
	let release: (output: string) => void = () => undefined;
	const slow: ITool = {
		name: 'slow', description: '很慢的工具', background: true,
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		execute: () => new Promise<string>(resolve => release = resolve),
	};
	const model = new FakeModel();
	const { runtime, ai, send } = setup(t, model, { extraTools: [slow], backgroundAfterMs: 10 });
	model.script = index => [index === 0 ? call('c1', 'slow') : say('收到结果了')];
	runtime.runs.start();
	send('做个慢活');
	await until(() => runtime.tasks.list(ai.memberId, { runningOnly: true }).length === 1);
	await runtime.runs.idle();

	const withTask = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([withTask.state, withTask.busy, withTask.runningTasks, withTask.run], ['waiting_tasks', true, 1, false]);

	// 任务结束的那一下：结果进时间线并唤醒成员。就在这一刻取快照，必须是 busy。
	let atTaskEnd: IWorkSnapshot | undefined;
	const unsubscribe = runtime.events.subscribe(({ event }) => {
		if (atTaskEnd || event.type !== 'timeline.appended' || event.memberId !== ai.memberId) return;
		if (runtime.tasks.list(ai.memberId, { runningOnly: true }).length > 0) return;
		atTaskEnd = runtime.work.snapshot(ai.memberId, 0);
	});
	release('慢活的结果');
	await runtime.tasks.idle();
	unsubscribe();
	await runtime.runs.idle();

	assert.ok(atTaskEnd, '应该看到了任务结束后的那次时间线变化');
	assert.equal(atTaskEnd.busy, true, '任务刚结束、成员正被唤醒，不能算停下来');
	assert.equal(atTaskEnd.settled, false);
	assert.notEqual(atTaskEnd.state, 'quiescent');
	assert.ok(atTaskEnd.pendingWake || atTaskEnd.run);

	const settled = await runtime.work.wait(ai.memberId, { quietMs: 30, timeoutMs: 5_000 });
	assert.equal(settled.settled, true);
	await runtime.close();
});

test('等审批也算在工作：state 是 running，phase 是 waiting_approval；phase 变了 version 不加', async t => {
	const guarded: ITool = {
		name: 'guarded', description: '需要审批的工具', defaultPolicy: 'ask',
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		execute: () => '做完了',
	};
	const model = new FakeModel();
	const { runtime, ai, send } = setup(t, model, { extraTools: [guarded], approvalTimeoutMs: 30_000 });
	model.script = index => [index === 0 ? call('c1', 'guarded') : say('好的')];
	let duringApproval: IWorkSnapshot | undefined;
	const unsubscribe = runtime.events.subscribe(({ event }) => {
		if (duringApproval || event.type !== 'approval.changed') return;
		const pending = runtime.approvals.list({ pendingOnly: true });
		if (pending.length === 0) return;
		duringApproval = runtime.work.snapshot(ai.memberId, 0);
		runtime.approvals.approve(pending[0]!.approvalId);
	});
	runtime.runs.start();
	send('用需要审批的工具做点事');
	await until(() => duringApproval !== undefined);
	unsubscribe();
	await runtime.runs.idle();

	assert.ok(duringApproval);
	assert.deepEqual([duringApproval.state, duringApproval.phase, duringApproval.busy, duringApproval.settled], ['running', 'waiting_approval', true, false]);
	assert.equal(duringApproval.version, 1, '只有 quiescent→running 那一次变；等审批只是 phase 变');
	await runtime.close();
});

test('整理上下文时 state 是 optimizing，也是 busy', async t => {
	let release: (() => void) | undefined;
	let held = false; // 只拦第一次压缩请求：放掉之后再来的是重新请求（方案不合规），直接返回，让整理运行自己结束。
	const client: IModelClient = {
		async respond(request, signal) {
			// 普通回复立刻返回；第一次压缩请求卡住，看来得及看状态。
			if (!request.textFormat) return { output: [say('好')], usage: undefined };
			if (held) return { output: [], usage: undefined };
			held = true;
			return await new Promise<IModelResponse>((resolve, reject) => {
				release = () => resolve({ output: [], usage: undefined });
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		},
	};
	const directory = chinesePrompts(temporaryDirectory(t));
	const runtime = new Runtime(':memory:', {
		dataDirectory: directory, ...runtimeDirectories(directory), models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: client, portableGitDirectory: null,
	});
	t.after(() => runtime.close());
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	runtime.runs.start();
	// 暂停时收消息不运行；恢复跑一轮攒够历史后再暂停，手动压缩是暂停时能发起的运行。
	runtime.runs.pause(ai.memberId);
	for (let index = 0; index < 33; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(ai.memberId);
	await runtime.runs.idle();
	runtime.runs.pause(ai.memberId);
	assert.equal(runtime.work.snapshot(ai.memberId).state, 'quiescent');

	runtime.runs.optimize(ai.memberId);
	const deadline = Date.now() + 5000;
	while (!release) {
		assert.ok(Date.now() < deadline, '5 秒内没有开始压缩请求');
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	const optimizing = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([optimizing.state, optimizing.phase, optimizing.busy, optimizing.quiescent, optimizing.stopReason], ['optimizing', 'optimizing', true, false, 'paused']);

	release();
	await runtime.runs.idle();
	assert.equal(runtime.work.snapshot(ai.memberId).state, 'quiescent');
});

test('运行结束、还有要处理的内容时，两轮运行之间看不到 quiescent', async t => {
	const model = new FakeModel();
	const { runtime, ai, send, changes } = setup(t, model);
	model.hold();
	model.script = index => [say(`第${index + 1}轮做完`)];
	runtime.runs.start();
	send('第一件');
	await until(() => model.requests.length === 1);
	send('第二件');
	model.release();
	await until(() => model.requests.length === 2);
	await runtime.runs.idle();
	await until(() => changes.length > 0 && changes.at(-1)!.state === 'quiescent');
	await runtime.close();

	const states = changes.map(item => item.state);
	assert.ok(states.includes('running'));
	assert.deepEqual(states.slice(0, -1).filter(state => state === 'quiescent'), [], '中途不能出现 quiescent');
	assert.equal(states.at(-1), 'quiescent');
	for (let index = 1; index < changes.length; index++) assert.ok(changes[index]!.version > changes[index - 1]!.version);
});

test('wait 带 sinceVersion：已经空闲的不会立刻返回，要等到下一次停下；超时返回的快照 version 没变', async t => {
	const model = new FakeModel();
	const { runtime, ai, send } = setup(t, model);
	model.script = () => [say('好')];
	runtime.runs.start();
	const idle = runtime.work.snapshot(ai.memberId);
	assert.equal(idle.state, 'quiescent');
	// 什么都没发生：等到超时，快照还是空闲，但 version 没变。
	const timedOut = await runtime.work.wait(ai.memberId, { sinceVersion: idle.version, timeoutMs: 200 });
	assert.deepEqual([timedOut.quiescent, timedOut.version], [true, idle.version]);
	// 先拿空闲时的 version → 发输入 → 等 version 比它大的那次停下。
	const stopped = runtime.work.wait(ai.memberId, { sinceVersion: idle.version, timeoutMs: 5_000 });
	send('做点事');
	const after = await stopped;
	assert.equal(after.settled, true);
	assert.equal(after.state, 'quiescent');
	assert.ok(after.version > idle.version);
	await runtime.close();
});

test('暂停：stopReason 是 paused（version 加一）；暂停中来了消息 state 是 pending', async t => {
	const model = new FakeModel();
	const { runtime, ai, send } = setup(t, model);
	runtime.runs.start();
	const before = runtime.work.snapshot(ai.memberId);
	runtime.runs.pause(ai.memberId);
	await until(() => runtime.work.snapshot(ai.memberId).stopReason === 'paused');
	const paused = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([paused.state, paused.stopReason, paused.status], ['quiescent', 'paused', 'paused']);
	assert.equal(paused.version, before.version + 1);

	send('暂停中来的消息');
	const pending = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([pending.state, pending.pendingWake, pending.stopReason, pending.busy], ['pending', true, 'paused', true]);

	runtime.runs.resume(ai.memberId);
	model.script = () => [say('好')];
	await runtime.runs.idle();
	const resumed = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([resumed.state, resumed.stopReason, resumed.status], ['quiescent', null, 'idle']);
	await runtime.close();
});

test('失败停止：stopReason 是 failed，wait 不用等超时就回；新输入重试的那一轮 stopReason 是 null', async t => {
	const model = new FakeModel();
	const { runtime, ai, send } = setup(t, model);
	model.script = () => { throw new ModelError('internal', '模型服务出错', false); };
	runtime.runs.start();
	send('做点事');
	await until(() => runtime.work.snapshot(ai.memberId).stopReason === 'failed');
	// 失败的那轮没走到 markSeen，输入还算没看过：pending + failed，busy。
	const failed = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([failed.state, failed.stopReason, failed.run, failed.quiescent], ['pending', 'failed', false, false]);

	// 有 stopReason 又没在运行（不会再自己跑）：wait 立刻返回，不用等满 timeoutMs。
	const started = Date.now();
	const stopped = await runtime.work.wait(ai.memberId, { timeoutMs: 5_000 });
	assert.ok(Date.now() - started < 1_000, '失败停下了就该立刻返回');
	assert.equal(stopped.stopReason, 'failed');

	// 新输入重试：这一轮里 stopReason 是 null，不带上一轮的 failed。
	model.hold();
	model.script = () => [say('这回好了')];
	send('再试一次');
	await until(() => model.requests.length === 2);
	const retrying = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([retrying.state, retrying.run, retrying.stopReason], ['running', true, null]);
	model.release();
	await runtime.runs.idle();
	await until(() => runtime.work.snapshot(ai.memberId).state === 'quiescent');
	const done = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([done.state, done.stopReason, done.status], ['quiescent', null, 'idle']);
	await runtime.close();
});

test('wait 等到超时就返回那一刻的快照，settled 是 false', async t => {
	let release: (output: string) => void = () => undefined;
	const hang: ITool = {
		name: 'hang', description: '一直不结束的工具', background: true,
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		execute: () => new Promise<string>(resolve => release = resolve),
	};
	const model = new FakeModel();
	const { runtime, ai, send } = setup(t, model, { extraTools: [hang], backgroundAfterMs: 10 });
	// 只有第一次请求去调它：每次都调的话，转后台一次、模型再要一次，会堆出一串任务。
	model.script = index => [index === 0 ? call('c1', 'hang') : say('等着')];
	runtime.runs.start();
	send('跑个不会结束的活');
	await until(() => runtime.tasks.list(ai.memberId, { runningOnly: true }).length === 1);
	await runtime.runs.idle();

	const started = Date.now();
	const snapshot = await runtime.work.wait(ai.memberId, { quietMs: 30, timeoutMs: 400 });
	assert.equal(snapshot.settled, false);
	assert.deepEqual([snapshot.state, snapshot.busy, snapshot.runningTasks], ['waiting_tasks', true, 1]);
	assert.ok(Date.now() - started >= 350, '要等满 timeoutMs 才返回');

	release('结束了');
	await runtime.tasks.idle();
	await runtime.close();
});

test('成员不存在时报错，长轮询也跟着拒掉', async t => {
	const model = new FakeModel();
	const { runtime } = setup(t, model);
	assert.throws(() => runtime.work.snapshot('M_NOPE0'), /成员不存在/);
	await assert.rejects(() => runtime.work.wait('M_NOPE0'), /成员不存在/);
	await runtime.close();
});

test('默认不再等静默窗口：quietMs 默认是 0', () => {
	assert.equal(DEFAULT_QUIET_MS, 0);
});

test('models.changed：上下文长度改小、没看过的内容够多了，pendingWake 翻转，Work 跟着重算', async t => {
	const contextWindow = { value: 100_000 };
	const models = new ModelConfig(() => ({
		defaultModel: { provider: 'test', model: 'fake' },
		providers: [{ id: 'test', baseUrl: 'http://127.0.0.1:1', apiKey: 'test', models: [{ model: 'fake', contextWindow: contextWindow.value }] }],
	}));
	const model = new FakeModel();
	const { runtime, human, ai, changes } = setup(t, model, { models });
	runtime.runs.start();
	const group = runtime.groups.create(human.memberId, '讨论', [ai.memberId]);
	// 群里没点名、没关注：内容进了时间线但不唤醒；窗口 10 万，三成阈值远没到。
	runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, '讨论'.repeat(100));
	const before = runtime.work.snapshot(ai.memberId);
	assert.deepEqual([before.state, before.pendingWake], ['quiescent', false]);

	// 窗口改成 200：没看过的内容超过三成，pendingWake 变成 true——只发 models.changed，Work 也要重算。
	contextWindow.value = 200;
	runtime.events.emit({ type: 'models.changed' });
	await until(() => changes.length > 0 && changes.at(-1)!.state === 'pending');
	const after = changes.at(-1)!;
	assert.deepEqual([after.state, after.pendingWake, after.version], ['pending', true, before.version + 1]);

	// 关掉以后不再重算：再发事件也不会有 work.changed；直接问快照/等也会被拒。
	const count = changes.length;
	await runtime.close();
	runtime.events.emit({ type: 'models.changed' });
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(changes.length, count);
	assert.throws(() => runtime.work.snapshot(ai.memberId), /运行时已关闭/);
	await assert.rejects(runtime.work.wait(ai.memberId), /运行时已关闭/);
});

/** 等到条件成立，最多等 5 秒；不用死等固定时间，测试快一点也不会 flaky。 */
async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('等太久了');
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}
