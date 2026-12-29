import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAi, leaveContext, memberOfRequest, testModels, testRuntime } from '../testing.ts';
import type { ISearchResult } from '../tools/chat/searchHistory.ts';
import { Describer } from './describe.ts';

test('后台任务：状态与退出码独立，其他任务在原始输出之前，区分输出丢失与没有输出', t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const describer = new Describer(runtime.members, runtime.groups);
	const task = { taskId: 'B_A', toolName: 'shell', output: '命令原文\n\n[exit code 3]' };
	const remainingTasks = [{ taskId: 'B_B', toolName: 'shell' }, { taskId: 'B_C', toolName: 'terminal' }];
	assert.equal(describer.taskResult({ ...task, status: 'completed', remainingTasks, wokeFromIdle: true }), [
		'Background task | B_A | Tool shell | Finished', 'Other running background tasks (2):',
		'- B_B (shell)', '- B_C (terminal)', '', 'Output:', task.output,
	].join('\n'));
	assert.equal(describer.taskResult({ ...task, status: 'failed' }), `Background task | B_A | Tool shell | Failed\nError:\n${task.output}`);
	const stopped = { ...task, status: 'interrupted' as const, output: '' };
	const header = 'Background task | B_A | Tool shell | Interrupted\nThe runtime exited while this task was running.\n\n';
	assert.equal(describer.taskResult({ ...stopped, stoppedOutput: 'lost' }), header + 'Output was not saved.');
	assert.equal(describer.taskResult({ ...stopped, stoppedOutput: 'none' }), header + 'No output before interruption.');
});

test('终端事件：接管请求原样附在状态之后，关闭时标识成员，交还时区分有没有等待', t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const describer = new Describer(runtime.members, runtime.groups);
	const { memberId } = runtime.members.createHuman('张三');
	const event = { terminalId: 'T_A', waiting: true, request: '请登录。\n完成后交还' };
	const request = `\nYour previous request:\n${event.request}`;
	assert.equal(describer.terminalEvent({ ...event, event: 'released' }),
		'Terminal event | T_A | Handed back\nThe user has handed the terminal back to you. You can continue.' + request);
	assert.equal(describer.terminalEvent({ ...event, event: 'declined' }),
		'Terminal event | T_A | Takeover declined\nThe user declined your takeover request. You can continue.' + request);
	assert.equal(describer.terminalEvent({ ...event, event: 'declined', unattended: true }),
		'Terminal event | T_A | Takeover declined\nThe user is currently unavailable to take over the terminal. Your takeover request was automatically declined in unattended mode. Continue other work if possible, or report the blocker.' + request);
	assert.equal(describer.terminalEvent({ ...event, event: 'closed', closedBy: memberId }),
		`Terminal event | T_A | Closed\n张三 (${memberId}) closed this terminal while you were waiting.` + request);
	assert.equal(describer.terminalEvent({ ...event, event: 'released', request: null }),
		'Terminal event | T_A | Handed back\nYou were waiting for the user to finish using this terminal.\nYou can now continue.');
	assert.equal(describer.terminalEvent({ ...event, event: 'released', request: null, waiting: false }),
		'Terminal event | T_A | Handed back\nThe user has finished using this terminal and handed it back to you.');
});

test('旧定时保留原来的周期和时间，附件丢失时保留名称和序号', t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const describer = new Describer(runtime.members, runtime.groups);
	assert.equal(describer.reminder({ reminderId: 'R_A', time: '2026-12-31 09:00', timeZone: 'Asia/Shanghai',
		repeat: '每天 09:00', next: '2027 年 1 月 1 日 周五 09:00', lateMs: 500, note: '报天气' }), [
		'Reminder | R_A | Due', 'Scheduled time: 2026-12-31 09:00 (Asia/Shanghai)', 'Schedule: 每天 09:00',
		'Next reminder: 2027 年 1 月 1 日 周五 09:00', '', 'Your reminder note:', '报天气',
	].join('\n'));
	const file = runtime.attachments.save('原稿.txt', Buffer.from('报告'));
	assert.equal(describer.userInput({ text: '', attachments: [{ ...file, path: '' }] }), 'Attachment 1 | 原稿.txt | Content unavailable');
});

test('私聊来源行：预览、模型输入与查历史中保留收发双方和转发来源', async t => {
	const inputs: (readonly object[])[] = [];
	const runtime = testRuntime(t, { models: testModels(), modelClient: {
		async respond(request) {
			inputs.push(request.input);
			return { output: [], usage: undefined };
		},
	} });
	t.after(() => runtime.close());
	const { memberId: peer } = runtime.members.createHuman('张三');
	const { memberId } = addAi(runtime, '沈安');
	const { messages, runs } = runtime;
	messages.send(peer, { kind: 'direct', memberId }, '请复核');
	messages.send(memberId, { kind: 'direct', memberId: peer }, '已复核');
	messages.send(peer, { kind: 'direct', memberId }, '通过', [], [], { source: 'CI', meta: { job: 'build' } });
	const incoming = `Direct message | From 张三 (${peer}) | To 沈安 (${memberId}) [you]`;
	const received = `${incoming}:\n请复核`;
	const sent = `Direct message | From 沈安 (${memberId}) [you] | To 张三 (${peer}):\n已复核`;
	const forwarded = `${incoming} | Forwarded from external source "CI":\njob: build\n\n通过`;
	const preview = await runs.contextPreview(memberId);
	const direct = preview.items.filter(item => item.kind === 'direct').map(item => item.value);
	assert.deepEqual(direct, [received, forwarded].map(text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })));
	runs.start();
	await runs.idle();
	assert.deepEqual(inputs[0]!.filter(item => direct.some(value => JSON.stringify(value) === JSON.stringify(item))), direct);
	leaveContext(runtime, memberId);
	const context = { memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const result = await runtime.tools.get('search_history')!.execute(context, { conversation: peer, order: 'oldest' }) as ISearchResult;
	assert.deepEqual(result.entries.map(entry => entry.text), [received, sent, forwarded]);
});

test('群聊事件：入群、关注、取消关注、移出、解散和恢复，不会唤醒成员', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId: owner } = addAi(runtime, '林岚');
	const { memberId: me } = addAi(runtime, '沈安');
	const { groups } = runtime;
	const { groupId } = groups.create(owner, '大厅', [me]);
	groups.setWatching(groupId, me, true, 'user');
	groups.setWatching(groupId, me, false, 'user');
	groups.updateMembers(owner, groupId, [], [me]);
	groups.updateMembers(owner, groupId, [me], []);
	runtime.memberFolders.remove(owner);
	runtime.restoreMember(owner);
	const preview = await runtime.runs.contextPreview(me);
	const events = preview.items.filter(item => item.kind === 'group_event').map(item => (item.value as { content: [{ text: string }] }).content[0].text);
	const header = `Group event | "大厅" (${groupId}) | `;
	const actor = `林岚 (${owner})`;
	const viewer = `沈安 (${me}) [you]`;
	const added = `Added\n${actor} added ${viewer} to the group.`;
	assert.deepEqual(events, [
		added,
		`Follow enabled\nThe user enabled following for ${viewer}.\nEvery new message in this group will wake you.`,
		`Follow disabled\nThe user disabled following for ${viewer}.\nOnly messages that mention you will wake you. Other messages will be available the next time you are woken.`,
		`Removed\n${actor} removed ${viewer} from the group.`,
		added,
		`Dissolved\nGroup creator ${actor} dissolved the group.`,
		'Restored\nThe group has been restored.',
	].map(body => header + body));
	assert.equal(runtime.timeline.hasPendingWake(me), false);
});

test('群聊来源行：查历史时区分发送者、被点名的人、所有人和外部来源', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const sender = runtime.members.createHuman('张三');
	const me = addAi(runtime, '沈安');
	const other = addAi(runtime, '林岚');
	const third = addAi(runtime, '陈屿');
	const { groupId } = runtime.groups.create(sender.memberId, '大厅', [me.memberId, other.memberId, third.memberId]);
	const target = { kind: 'group', groupId } as const;
	const { messages } = runtime;
	messages.send(sender.memberId, target, '问我', [me.memberId]);
	messages.send(sender.memberId, target, '问同事', [other.memberId]);
	messages.send(sender.memberId, target, '问我们', [me.memberId, other.memberId]);
	messages.send(sender.memberId, target, '问两位同事', [third.memberId, other.memberId]);
	messages.send(sender.memberId, target, '问全群', 'all');
	messages.send(sender.memberId, target, '通知');
	messages.send(me.memberId, target, '我来问', [sender.memberId]);
	messages.send(me.memberId, target, '我问全群', 'all');
	messages.send(me.memberId, target, '我来通知');
	const external = { source: 'CI', meta: { job: 'build' } };
	messages.send(sender.memberId, target, '失败', [me.memberId], [], external);
	messages.send(sender.memberId, target, '成功', [], [], external);

	leaveContext(runtime, me.memberId);
	const context = { memberId: me.memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const result = await runtime.tools.get('search_history')!.execute(context, { conversation: groupId, order: 'oldest', limit: 20 }) as ISearchResult;
	const group = `Group chat "大厅" (${groupId}) | From`;
	const label = (member: typeof me) => `${member.name} (${member.memberId})`;
	const self = `${label(me)} [you]`;
	const from = `${group} ${label(sender)}`;
	const sent = `${group} ${self}`;
	const mention = 'Mentions';
	const everyone = 'Mentions everyone';
	const source = 'Forwarded from external source "CI"';
	const end = ':\n';
	const pair = (a: typeof me, b: typeof me) => [a, b].sort((x, y) => x.memberId < y.memberId ? -1 : 1)
		.map(member => member === me ? self : label(member)).join(', ');
	assert.deepEqual(result.entries.map(entry => entry.text), [
		`${from} | ${mention} ${self}${end}问我`,
		`${from} | ${mention} ${label(other)}${end}问同事`,
		`${from} | ${mention} ${pair(me, other)}${end}问我们`,
		`${from} | ${mention} ${pair(other, third)}${end}问两位同事`,
		`${from} | ${everyone}${end}问全群`,
		`${from}${end}通知`,
		`${sent} | ${mention} ${label(sender)}${end}我来问`,
		`${sent} | ${everyone}${end}我问全群`,
		`${sent}${end}我来通知`,
		`${from} | ${mention} ${self} | ${source}${end}job: build\n\n失败`,
		`${from} | ${source}${end}job: build\n\n成功`,
	]);
});

test('群聊来源行：两名被点名者和旁观者的预览名单同序，模型输入只在本人后加标记', async t => {
	const requests = new Map<string, readonly object[]>();
	const runtime = testRuntime(t, { models: testModels(), modelClient: {
		async respond(request) {
			requests.set(memberOfRequest(request), request.input);
			return { output: [], usage: undefined };
		},
	} });
	t.after(() => runtime.close());
	const sender = runtime.members.createHuman('张三');
	const viewers = ['林岚', '沈安', '陈屿'].map(name => addAi(runtime, name));
	const { groupId } = runtime.groups.create(sender.memberId, '审查组', viewers.map(member => member.memberId));
	const ids = viewers.slice(0, 2).map(member => member.memberId).sort();
	const message = runtime.messages.send(sender.memberId, { kind: 'group', groupId }, '请复核', ids.toReversed());
	assert.deepEqual(message.mentionedMemberIds, ids);
	runtime.runs.start();
	await runtime.runs.idle();
	assert.deepEqual([...requests.keys()].sort(), ids);
	for (const { memberId } of viewers) {
		const preview = await runtime.runs.contextPreview(memberId);
		const labels = ids.map(id => {
			const name = runtime.members.name(id);
			return `${name} (${id})${id === memberId ? ' [you]' : ''}`;
		});
		const text = `Group chat "审查组" (${groupId}) | From 张三 (${sender.memberId}) | Mentions ${labels.join(', ')}:\n请复核`;
		const expected = { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
		assert.deepEqual(preview.items.filter(item => item.kind === 'group').map(item => item.value), [expected]);
		if (ids.includes(memberId)) assert.deepEqual(requests.get(memberId)!.at(-1), expected);
	}
});
