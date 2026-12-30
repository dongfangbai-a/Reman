import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';
import { test } from 'node:test';
import { ModelError } from '../models/client.ts';
import { addAi, temporaryDirectory, testModels, testRuntime } from '../testing.ts';
import type { IDesktopNotification } from './center.ts';
import { DEFAULT_NOTIFICATION_SETTINGS, NotificationSettingsStore } from './settings.ts';

test('通知设置：文件不存在时是默认值，保存后持久化并校验非法输入', t => {
	const path = join(temporaryDirectory(t), 'notifications.json');
	const store = new NotificationSettingsStore(path);
	assert.deepEqual(store.snapshot(), { settings: DEFAULT_NOTIFICATION_SETTINGS, initialized: false });

	const saved = store.update({ messageNotifications: 'mentions', notifyHumans: ['H_1', 'H_1', 'H_2'] });
	assert.deepEqual(saved, {
		settings: { inboxNotifications: true, failureNotifications: true, messageNotifications: 'mentions', notifyHumans: ['H_1', 'H_2'], stopReminderMemberIds: [] },
		initialized: true,
	});
	assert.equal(JSON.parse(readFileSync(path, 'utf8')).messageNotifications, 'mentions');

	const reloaded = new NotificationSettingsStore(path);
	assert.deepEqual(reloaded.snapshot(), saved);
	assert.throws(() => reloaded.update({ messageNotifications: 'loud' }), /messageNotifications/);
	assert.throws(() => reloaded.update({ inboxNotifications: 'yes' }), /inboxNotifications/);
	assert.throws(() => reloaded.update({ notifyHumans: 'H_1' }), /notifyHumans/);
	assert.throws(() => reloaded.update(null), /通知设置/);
	// 失败不改变内存和文件。
	assert.deepEqual(reloaded.snapshot(), saved);

	const cleared = reloaded.update({ inboxNotifications: false, notifyHumans: null });
	assert.deepEqual(cleared.settings, { inboxNotifications: false, failureNotifications: true, messageNotifications: 'mentions', notifyHumans: null, stopReminderMemberIds: [] });
});

test('通知中心：审批和接管请求生成待处理通知，首次已有状态不补发', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const received: unknown[] = [];
	const unsubscribe = runtime.notifications.subscribe(notification => received.push(notification));
	t.after(unsubscribe);
	const runId = Number(runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 1)`, ai.memberId).lastId);

	const controller = new AbortController();
	const pending = runtime.approvals.request({
		memberId: ai.memberId, runId, callId: 'call-1', nestedIndex: null,
		toolName: 'shell', args: { command: 'ls -la' }, reasons: [], protectedReasons: [], runKey: 'shell',
	}, controller.signal);
	void pending.catch(() => undefined);
	await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(received.length, 1);
	assert.deepEqual(received[0], {
		id: 1, kind: 'approval', title: '沈安 等待你审批', body: '执行命令：ls -la', tag: 'approval-1',
		path: `/members/${ai.memberId}`, openOverview: true,
	});
	controller.abort();
	await assert.rejects(pending);

	// 关掉待处理通知：新审批不推，但基线继续更新；重新打开后只推再出现的。
	runtime.notifications.updateSettings({ inboxNotifications: false });
	const second = new AbortController();
	const secondPending = runtime.approvals.request({
		memberId: ai.memberId, runId, callId: 'call-2', nestedIndex: null,
		toolName: 'write_file', args: { path: 'D:/a.txt' }, reasons: [], protectedReasons: [], runKey: 'write_file',
	}, second.signal);
	void secondPending.catch(() => undefined);
	await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(received.length, 1);
	second.abort();
	await assert.rejects(secondPending);
	runtime.notifications.updateSettings({ inboxNotifications: true });
	assert.equal(received.length, 1);
	assert.ok(human);
	runtime.close();
});

test('通知中心：消息通知按设置、提醒真人和点名规则生成，点击路径带消息 ID', t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const received: any[] = [];
	runtime.notifications.subscribe(notification => received.push(notification));

	// 默认关闭真人消息。
	runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, '默认不提醒');
	assert.equal(received.length, 0);

	runtime.notifications.updateSettings({ messageNotifications: 'all' });
	const direct = runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, '你好呀');
	assert.equal(received.length, 1);
	assert.deepEqual(received[0], {
		id: 1, kind: 'message', title: '沈安', body: '你好呀', tag: `message-${human.memberId}-D:${[ai.memberId, human.memberId].sort().join(':')}`,
		path: `/as/${human.memberId}/direct/${ai.memberId}?message=${direct.messageId}`,
	});

	// 群聊只提醒被点名的真人（私聊和 @ 模式）。
	runtime.notifications.updateSettings({ messageNotifications: 'mentions' });
	const group = runtime.groups.create(human.memberId, '测试群', [ai.memberId]);
	runtime.messages.send(ai.memberId, { kind: 'group', groupId: group.groupId }, '没人点名');
	assert.equal(received.length, 1);
	const mentioned = runtime.messages.send(ai.memberId, { kind: 'group', groupId: group.groupId }, '点你一下', [human.memberId]);
	assert.equal(received.length, 2);
	assert.equal(received[1].title, '测试群');
	assert.equal(received[1].body, `[有人@张三] 沈安：点你一下`);
	assert.equal(received[1].path, `/as/${human.memberId}/group/${group.groupId}?message=${mentioned.messageId}`);

	// 不提醒的真人勾选成空列表时，私聊也不提醒。
	runtime.notifications.updateSettings({ messageNotifications: 'all', notifyHumans: [] });
	runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, '不提醒');
	assert.equal(received.length, 2);
	runtime.close();
});

test('通知中心：成员出错只在新变成 failed 时推，关闭开关时继续记基线', t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const received: any[] = [];
	runtime.notifications.subscribe(notification => received.push(notification));

	const fail = (error: string) => {
		const result = runtime.db.run(`INSERT INTO runs (member_id, kind, status, error, started_at, ended_at) VALUES (?, 'response', 'failed', ?, 1, 2)`, ai.memberId, error);
		runtime.events.emit({ type: 'run.changed', memberId: ai.memberId, runId: Number(result.lastId) });
	};
	// 历史运行只有原始报错，通知只显示安全的终态。
	fail('模型服务返回 500，原文含上游回显');
	assert.equal(received.length, 1);
	assert.deepEqual(received[0], {
		id: 1, kind: 'failure', title: '沈安 因出错停止', body: '运行出错', tag: `failed-${ai.memberId}`, path: `/members/${ai.memberId}`,
	});
	// 同一个失败状态再次触发事件不重复推。
	runtime.events.emit({ type: 'run.changed', memberId: ai.memberId, runId: 1 });
	assert.equal(received.length, 1);

	// 关着开关时又失败了（这里直接改库模拟），基线跟上；打开后不会补推。
	runtime.notifications.updateSettings({ failureNotifications: false });
	const ai2 = addAi(runtime, '陈屿');
	const result = runtime.db.run(`INSERT INTO runs (member_id, kind, status, error, started_at, ended_at) VALUES (?, 'response', 'failed', '又出错', 1, 2)`, ai2.memberId);
	runtime.events.emit({ type: 'run.changed', memberId: ai2.memberId, runId: Number(result.lastId) });
	assert.equal(received.length, 1);
	runtime.notifications.updateSettings({ failureNotifications: true });
	runtime.events.emit({ type: 'run.changed', memberId: ai2.memberId, runId: Number(result.lastId) });
	assert.equal(received.length, 1);
	assert.ok(human);
	runtime.close();
});

test('停止后提醒：设置持久、开启不补发，完成两次各提醒一次，手动关闭才停', async t => {
	const notificationSettingsPath = join(temporaryDirectory(t), 'notifications.json');
	const runtime = testRuntime(t, { notificationSettingsPath, models: testModels(), modelClient: { async respond() { return { output: [], usage: undefined }; } } });
	t.after(() => runtime.close());
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const got: IDesktopNotification[] = [];
	runtime.notifications.subscribe(n => got.push(n));
	assert.throws(() => runtime.notifications.setStopReminder(human.memberId, true), /不是 AI/);
	runtime.notifications.setStopReminder(ai.memberId, true);
	await immediate();
	assert.equal(got.length, 0);
	runtime.runs.start();
	const finish = async () => {
		runtime.timeline.appendUserInput(ai.memberId, { text: '测试提醒' });
		await runtime.runs.idle();
		await immediate();
	};
	await finish();
	await finish();
	assert.deepEqual(got.map(n => [n.kind, n.title, n.path, n.showInForeground]), [1, 2].map(() => ['member_stop', '沈安 已空闲', `/members/${ai.memberId}`, true]));
	assert.deepEqual(runtime.notifications.settingsSnapshot().settings.stopReminderMemberIds, [ai.memberId]);
	assert.deepEqual(new NotificationSettingsStore(notificationSettingsPath).snapshot().settings.stopReminderMemberIds, [ai.memberId]);
	runtime.runs.pause(ai.memberId);
	await immediate();
	runtime.runs.resume(ai.memberId);
	await immediate();
	assert.equal(got.length, 2);
	runtime.notifications.setStopReminder(ai.memberId, false);
	await finish();
	assert.equal(got.length, 2);
});

test('停止后提醒：合并出错、关闭出错通知后兜底、运行中断均可在前台显示', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const ai = addAi(runtime, '沈安');
	const got: IDesktopNotification[] = [];
	runtime.notifications.subscribe(n => got.push(n));
	runtime.notifications.setStopReminder(ai.memberId, true);
	const stop = async (status: 'failed' | 'stopped', reason?: string) => {
		const { lastId } = runtime.db.run(`INSERT INTO runs (member_id,kind,status,start_reason,stop_reason,error,started_at,ended_at)
			VALUES (?, 'response', ?, 'message', ?, '测试停止原因', 1, 2)`, ai.memberId, status, reason ?? null);
		runtime.events.emit({ type: 'run.changed', memberId: ai.memberId, runId: lastId });
		await immediate();
		runtime.events.emit({ type: 'run.changed', memberId: ai.memberId, runId: lastId });
		await immediate();
	};
	await stop('failed');
	assert.deepEqual(got.map(n => [n.kind, n.showInForeground, n.tag]), [['failure', true, `failed-${ai.memberId}`]]);
	// 清除上一轮的异常状态，再触发新的错误。
	runtime.db.run(`INSERT INTO runs (member_id,kind,status,started_at,ended_at) VALUES (?, 'response', 'completed', 3, 4)`, ai.memberId);
	runtime.work.snapshot(ai.memberId);
	runtime.notifications.updateSettings({ failureNotifications: false });
	await stop('failed');
	await stop('stopped', 'sdk_stopped');
	assert.deepEqual(got.map(n => [n.kind, n.title, n.showInForeground]), [
		['failure', '沈安 因出错停止', true], ['member_stop', '沈安 因出错停止', true], ['member_stop', '沈安 运行中断', true],
	]);
});

test('停止后提醒：同一成员重复失败各提醒一次，取消订阅后不补发，后续失败恢复普通策略', async t => {
	const runtime = testRuntime(t, { models: testModels(), modelClient: { async respond() { throw new ModelError('internal', '模型出错', false); } } });
	t.after(() => runtime.close());
	const ai = addAi(runtime, '沈安');
	const got: IDesktopNotification[] = [];
	runtime.notifications.subscribe(n => got.push(n));
	runtime.runs.start();
	const fail = async () => {
		runtime.timeline.appendUserInput(ai.memberId, { text: '触发失败' });
		await runtime.runs.idle();
		await immediate();
		assert.equal(runtime.work.snapshot(ai.memberId).stopReason, 'failed');
	};
	runtime.notifications.setStopReminder(ai.memberId, true);
	await fail();
	await fail();
	assert.deepEqual(got.map(n => [n.kind, n.showInForeground]), [['failure', true], ['failure', true]]);
	runtime.notifications.setStopReminder(ai.memberId, false);
	runtime.events.emit({ type: 'member.changed', memberId: ai.memberId });
	await immediate();
	assert.equal(got.length, 2);
	await fail();
	assert.equal(got.length, 3);
	assert.equal(got[2]!.kind, 'failure');
	assert.equal(got[2]!.showInForeground, undefined);
	runtime.notifications.setStopReminder(ai.memberId, true);
	await immediate();
	assert.equal(got.length, 3);
});

for (const fail of [false, true]) test(`停止后提醒：${fail ? '出错' : '正常'}结束后仍有后台任务，等后续工作完成再提醒`, async t => {
	let release!: (value: string) => void;
	let count = 0;
	const runtime = testRuntime(t, { models: testModels(), autoApprove: true, backgroundAfterMs: 10,
		extraTools: [{ name: 'slow', description: '慢任务', background: true, parameters: { type: 'object', properties: {}, additionalProperties: false },
			execute: () => new Promise<string>(resolve => release = resolve) }],
		modelClient: { async respond() {
			if (++count === 2 && fail) throw new ModelError('internal', '模型出错', false);
			return { output: count === 1 ? [{ type: 'function_call', name: 'slow', call_id: 'slow', arguments: '{}' }] : [], usage: undefined };
		} },
	});
	t.after(() => runtime.close());
	const ai = addAi(runtime, '沈安', { tools: ['slow'] });
	const got: IDesktopNotification[] = [];
	runtime.notifications.subscribe(n => got.push(n));
	runtime.notifications.setStopReminder(ai.memberId, true);
	runtime.runs.start();
	runtime.timeline.appendUserInput(ai.memberId, { text: '启动慢任务' });
	await runtime.runs.idle();
	await immediate();
	const beforeTaskFinished = count;
	try {
		const waiting = runtime.work.snapshot(ai.memberId);
		assert.equal(waiting.state, 'waiting_tasks');
		assert.equal(waiting.stopReason, fail ? 'failed' : null);
		assert.equal(got.length, 0);
	} finally { release?.('做完了'); }
	await runtime.tasks.idle();
	await runtime.runs.idle();
	await immediate();
	assert.equal(count, beforeTaskFinished + 1);
	assert.deepEqual(got.map(n => [n.kind, n.showInForeground]), [['member_stop', true]]);
});
