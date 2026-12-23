import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setPromptLanguage } from '../prompts/index.ts';
import { addAi, leaveContext, memberOfRequest, testModels, testRuntime } from '../testing.ts';
import type { ISearchResult } from '../tools/chat/searchHistory.ts';

for (const lang of ['zh', 'en'] as const) {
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
