import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPromptLanguage } from '../prompts/index.ts';
import { addAi, leaveContext, memberOfRequest, testModels, testRuntime } from '../testing.ts';
import type { ISearchResult } from '../tools/chat/searchHistory.ts';

for (const lang of ['zh', 'en'] as const) {
	test(`私聊来源行（${lang}）：预览、模型输入与查历史中保留收发双方和转发来源`, async t => {
		const inputs: (readonly object[])[] = [];
		const runtime = testRuntime(t, { models: testModels(), modelClient: {
			async respond(request) {
				inputs.push(request.input);
				return { output: [], usage: undefined };
			},
		} });
		t.after(() => runtime.close());
		setPromptLanguage(lang);
		t.after(() => setPromptLanguage('zh'));
		const { memberId: peer } = runtime.members.createHuman('张三');
		const { memberId } = addAi(runtime, '沈安');
		const { messages, runs } = runtime;
		messages.send(peer, { kind: 'direct', memberId }, '请复核');
		messages.send(memberId, { kind: 'direct', memberId: peer }, '已复核');
		messages.send(peer, { kind: 'direct', memberId }, '通过', [], [], { source: 'CI', meta: { job: 'build' } });
		const incoming = lang === 'zh' ? `私聊 | 发送者 张三(${peer}) | 接收者 沈安(${memberId}) [你]` : `Direct message | From 张三 (${peer}) | To 沈安 (${memberId}) [you]`;
		const received = `${incoming}${lang === 'zh' ? '：' : ':'}\n请复核`;
		const sent = lang === 'zh' ? `私聊 | 发送者 沈安(${memberId}) [你] | 接收者 张三(${peer})：\n已复核` : `Direct message | From 沈安 (${memberId}) [you] | To 张三 (${peer}):\n已复核`;
		const forwarded = `${incoming} | ${lang === 'zh' ? '转发自外部来源「CI」：' : 'Forwarded from external source "CI":'}\njob: build\n\n通过`;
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

	test(`群聊事件（${lang}）：入群、关注、取消关注、移出、解散和恢复，不会唤醒成员`, async t => {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		setPromptLanguage(lang);
		t.after(() => setPromptLanguage('zh'));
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
		const zh = lang === 'zh';
		const header = zh ? `群聊事件 | 「大厅」(${groupId}) | ` : `Group event | "大厅" (${groupId}) | `;
		const actor = zh ? `林岚(${owner})` : `林岚 (${owner})`;
		const viewer = zh ? `沈安(${me}) [你]` : `沈安 (${me}) [you]`;
		const added = zh ? `加入群聊\n${actor} 将${viewer} 加入了群聊。` : `Added\n${actor} added ${viewer} to the group.`;
		assert.deepEqual(events, [
			added,
			zh ? `开启关注\n用户为${viewer} 开启了群聊关注。\n此后该群的每条新消息都会唤醒你。` : `Follow enabled\nThe user enabled following for ${viewer}.\nEvery new message in this group will wake you.`,
			zh ? `取消关注\n用户为${viewer} 取消了群聊关注。\n此后该群只有提及你的消息会唤醒你，其他消息会在你下次被唤醒时一并提供。` : `Follow disabled\nThe user disabled following for ${viewer}.\nOnly messages that mention you will wake you. Other messages will be available the next time you are woken.`,
			zh ? `移出群聊\n${actor} 将${viewer} 移出了群聊。` : `Removed\n${actor} removed ${viewer} from the group.`,
			added,
			zh ? `群聊解散\n群聊创建者${actor} 解散了群聊。` : `Dissolved\nGroup creator ${actor} dissolved the group.`,
			zh ? '群聊恢复\n该群聊已恢复。' : 'Restored\nThe group has been restored.',
		].map(body => header + body));
		assert.equal(runtime.timeline.hasPendingWake(me), false);
	});

	test(`群聊来源行（${lang}）：查历史时区分发送者、被点名的人、所有人和外部来源`, async t => {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		setPromptLanguage(lang);
		t.after(() => setPromptLanguage('zh'));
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
		const zh = lang === 'zh';
		const group = zh ? `群聊「大厅」(${groupId}) | 发送者` : `Group chat "大厅" (${groupId}) | From`;
		const label = (member: typeof me) => `${member.name}${zh ? '' : ' '}(${member.memberId})`;
		const self = `${label(me)} ${zh ? '[你]' : '[you]'}`;
		const from = `${group} ${label(sender)}`;
		const sent = `${group} ${self}`;
		const mention = zh ? '提及' : 'Mentions';
		const everyone = zh ? '提及所有人' : 'Mentions everyone';
		const source = zh ? '转发自外部来源「CI」' : 'Forwarded from external source "CI"';
		const end = zh ? '：\n' : ':\n';
		const pair = (a: typeof me, b: typeof me) => [a, b].sort((x, y) => x.memberId < y.memberId ? -1 : 1)
			.map(member => member === me ? self : label(member)).join(zh ? '、' : ', ');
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

	test(`群聊来源行（${lang}）：两名被点名者和旁观者的预览名单同序，模型输入只在本人后加标记`, async t => {
		const requests = new Map<string, readonly object[]>();
		const runtime = testRuntime(t, { models: testModels(), modelClient: {
			async respond(request) {
				requests.set(memberOfRequest(request), request.input);
				return { output: [], usage: undefined };
			},
		} });
		t.after(() => runtime.close());
		setPromptLanguage(lang);
		t.after(() => setPromptLanguage('zh'));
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
				return lang === 'zh' ? `${name}(${id})${id === memberId ? ' [你]' : ''}` : `${name} (${id})${id === memberId ? ' [you]' : ''}`;
			});
			const text = lang === 'zh'
				? `群聊「审查组」(${groupId}) | 发送者 张三(${sender.memberId}) | 提及 ${labels.join('、')}：\n请复核`
				: `Group chat "审查组" (${groupId}) | From 张三 (${sender.memberId}) | Mentions ${labels.join(', ')}:\n请复核`;
			const expected = { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
			assert.deepEqual(preview.items.filter(item => item.kind === 'group').map(item => item.value), [expected]);
			if (ids.includes(memberId)) assert.deepEqual(requests.get(memberId)!.at(-1), expected);
		}
	});
}
