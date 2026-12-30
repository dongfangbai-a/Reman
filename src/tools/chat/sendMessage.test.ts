import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { IMember } from '../../members/members.ts';
import type { IModelClient } from '../../models/client.ts';
import { addAi, temporaryDirectory, testModels, testRuntime } from '../../testing.ts';

const mention = (member: IMember) => ({ name: member.name, id: member.memberId });

function setup(t: TestContext) {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '安和', { directMessage: 'all' });
	const player = addAi(runtime, '北辰', { directMessage: 'all' });
	const group = runtime.groups.create(host.memberId, '大群', [human.memberId, player.memberId]);
	const direct = { target_name: player.name, target: player.memberId };
	const chat = { target_name: group.name, target: group.groupId };
	const context = { memberId: host.memberId, workingDirectory: host.defaultWorkingDirectory!, signal: new AbortController().signal };
	const send = (args: object) => runtime.tools.call(context, 'send_message', JSON.stringify({ text: '正文', ...args }));
	return { runtime, host, human, player, group, direct, chat, send };
}

test('私聊：名称和 ID 必须同时填写并准确匹配，不能改投、给自己发或者绕过通信权限', async t => {
	const { runtime, host, player, human, direct, send } = setup(t);
	const denied = addAi(runtime, '北风');
	const importFile = t.mock.method(runtime.attachments, 'importFile');
	for (const [args, reason] of [
		[{ target: player.memberId }, /target_name/], [{ target_name: player.name }, /target/],
		[{ ...direct, target_name: ' ' }, /target_name/], [{ ...direct, target_name: 123 }, /target_name/],
		[{ ...direct, target_name: human.name }, /名称与 ID 不匹配/], [{ ...direct, target_name: player.name + ' ' }, /名称与 ID 不匹配/],
		[{ ...direct, target: human.memberId }, /名称与 ID 不匹配/], [{ ...direct, target: 'M_MISSING' }, /成员不存在/],
		[{ target: host.memberId, target_name: host.name }, /自己私聊/], [{ target: denied.memberId, target_name: denied.name }, /无法私聊/],
		[{ ...direct, mentions: [mention(human)] }, /私聊不能点名/], [{ ...direct, mentions: ['all'] }, /私聊不能点名/],
	] as const) {
		const result = await send({ ...args, attachments: ['not-imported.txt'] });
		assert.equal(result.isError, true);
		assert.match(result.output, reason);
	}
	assert.equal(importFile.mock.callCount(), 0);
	assert.equal(runtime.db.get('SELECT 1 FROM messages'), undefined);
	assert.equal(runtime.timeline.hasPendingWake(player.memberId), false);
	assert.equal((await send(direct)).output, 'Sent');
	assert.equal(runtime.timeline.hasPendingWake(player.memberId), true);
	assert.equal(runtime.messages.conversations(human.memberId).some(item => item.lastMessage), false);
});

test('群聊：任一点名错配、非成员、裸 ID、混用 all 或错误群名都拒绝整条消息', async t => {
	const { runtime, host, human, player, chat, send } = setup(t);
	const outsider = runtime.members.createHuman('群外');
	const other = runtime.groups.create(human.memberId, '小群', [player.memberId]);
	const valid = mention(player);
	const wrong = { ...valid, name: human.name };
	for (const mentions of [
		[mention(human), wrong], [wrong, valid], [valid, wrong], [mention(outsider)], [mention(host)],
		[human.memberId], [valid, 'all'], ['all', valid], ['all', 'all'], 'all', null, [null],
		[{ id: valid.id }], [{ name: valid.name }], [{ ...valid, extra: true }], [{ ...valid, id: chat.target }],
	]) {
		const result = await send({ ...chat, mentions, attachments: ['not-imported.txt'] });
		assert.equal(result.isError, true);
		assert.match(result.output, /mentions|不是该群聊中的其他成员/);
	}
	assert.match((await send({ ...chat, target_name: other.name })).output, /名称与 ID 不匹配/);
	assert.match((await send({ target_name: other.name, target: other.groupId })).output, /群聊不存在/);
	assert.equal(runtime.db.get('SELECT 1 FROM messages'), undefined);
	assert.equal(runtime.db.get('SELECT 1 FROM message_recipients'), undefined);
	assert.equal(runtime.timeline.hasPendingWake(player.memberId), false);
});

test('群聊：按点名顺序回显、重复去重，正文提名字不点名，单独 all 点名所有人', async t => {
	const { runtime, player, human, group, chat, send } = setup(t);
	const target = { kind: 'group' as const, groupId: group.groupId };
	const last = () => runtime.messages.list(player.memberId, target, { limit: 1 })[0]!;
	assert.equal((await send({ ...chat, text: '北辰，请发言。' })).output, 'Sent, no mention');
	assert.equal(runtime.timeline.hasPendingWake(player.memberId), false);
	assert.equal((await send({ ...chat, mentions: [mention(player)] })).output, 'Sent, mentioning 北辰');
	assert.deepEqual(last().mentionedMemberIds, [player.memberId]);
	assert.equal(runtime.timeline.hasPendingWake(player.memberId), true);
	const listed = await send({ ...chat, mentions: [mention(player), mention(human), mention(player)] });
	assert.equal(listed.output, 'Sent, mentioning 北辰, 张三');
	assert.equal(last().mentionAll, false);
	assert.equal((await send({ ...chat, mentions: ['all'] })).output, 'Sent, mentioning everyone');
	assert.equal(last().mentionAll, true);
});

test('直接、more_tools、脚本调用都在敏感附件审批前拦截错配；审批期间群成员被移出时不导入附件', async t => {
	const directory = temporaryDirectory(t);
	const file = join(directory, 'secret-key');
	writeFileSync(file, 'test-only');
	const calls: { name: string; args: object }[] = [];
	let index = 0;
	const client: IModelClient = { async respond() {
		const call = calls[index++];
		return { output: call ? [{ type: 'function_call', call_id: `c${index}`, name: call.name, arguments: JSON.stringify(call.args) }] : [], usage: undefined };
	} };
	const runtime = testRuntime(t, { dataDirectory: directory, models: testModels(), modelClient: client });
	t.after(() => runtime.close());
	const host = addAi(runtime, '安和', { tools: ['run_tool_script'] });
	const human = runtime.members.createHuman('张三');
	const group = runtime.groups.create(host.memberId, '项目群', [human.memberId]);
	const chat = { target_name: group.name, target: group.groupId, text: '', attachments: [file] };
	const wrong = { ...chat, mentions: [{ name: host.name, id: human.memberId }] };
	calls.push(
		{ name: 'send_message', args: { ...chat, target: human.memberId } },
		{ name: 'more_tools', args: { action: 'call', tool_name: 'send_message', arguments: wrong } },
		{ name: 'run_tool_script', args: { script: `return await tools.send_message(${JSON.stringify(wrong)})` } },
		{ name: 'send_message', args: { ...chat, mentions: [mention(human)] } },
	);
	const importFile = t.mock.method(runtime.attachments, 'importFile');
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'approval.changed') return;
		const pending = runtime.approvals.list({ pendingOnly: true }).find(item => item.approvalId === event.approvalId);
		if (!pending) return;
		if (pending.callId === 'c4') runtime.groups.updateMembers(host.memberId, group.groupId, [], [human.memberId]);
		runtime.approvals.approve(pending.approvalId);
	});
	runtime.runs.start();
	runtime.timeline.appendUserInput(host.memberId, { text: '测试消息校验' });
	await runtime.runs.idle();
	assert.deepEqual(runtime.approvals.list().map(item => item.callId), ['c4']);
	const results = runtime.timeline.all(host.memberId).flatMap(item => item.kind === 'tool_result' ? [item.result.output] : []);
	assert.equal(results.length, 4);
	for (const result of results.slice(0, 3)) assert.match(result, /名称与 ID 不匹配/);
	assert.match(results[3]!, /不是该群聊中的其他成员/);
	assert.equal(importFile.mock.callCount(), 0);
	assert.equal(runtime.db.get('SELECT 1 FROM attachments'), undefined);
	assert.equal(runtime.db.get('SELECT 1 FROM messages'), undefined);
});
