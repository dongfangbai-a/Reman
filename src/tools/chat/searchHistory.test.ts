import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Describer } from '../../runs/describe.ts';
import { addAi, leaveContext, testRuntime } from '../../testing.ts';
import { createSearchHistoryTool, timeBoundary, type ISearchResult } from './searchHistory.ts';

test('查历史：关键词、限定对话和发送者、条数和顺序，包括自己的工具结果', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const alice = addAi(runtime, '陈屿');
	const group = runtime.groups.create(human.memberId, '大厅', [host.memberId, alice.memberId]);
	const groupTarget = { kind: 'group', groupId: group.groupId } as const;
	runtime.messages.send(human.memberId, groupTarget, '今晚谁是狼人？');
	runtime.messages.send(alice.memberId, groupTarget, '我觉得顾宁是狼人', [host.memberId]);
	runtime.messages.send(host.memberId, groupTarget, '天亮了');
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '狼人杀规则发你了');
	await sleep(5);
	const runId = runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'completed', 0)`, host.memberId).lastId;
	const requestId = runtime.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'completed', 0)`, runId).lastId;
	runtime.timeline.appendToolResult(host.memberId, requestId, { callId: 'c1', name: 'shell', output: '狼人.txt', isError: false });
	leaveContext(runtime, host.memberId);

	const search = async (args: object) => (await runtime.tools.call({ memberId: host.memberId, workingDirectory: process.cwd(), signal: new AbortController().signal }, 'search_history', JSON.stringify(args))).output
		.replace(/ \(((M|G)_[A-Z0-9]{4})\)/g, '').replace(/\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] /g, '')
		// 开头写一次时区和偏移，这里只看格式。
		.replace(/\nTime zone: [\w/]+ \(UTC[+-]\d\d:\d\d\)/, '');

	assert.deepEqual([
		await search({ keywords: ['狼人'] }),
		await search({ conversation: group.groupId, sender: alice.memberId }),
		await search({ keywords: ['天亮', '规则'], match: 'any', order: 'oldest', limit: 1 }),
		await search({ keywords: ['不存在'] }),
	], [
		[
			'History search | 4 matches',
			'Tool result | shell\n狼人.txt',
			'Direct message | From 张三 | To 沈安 [you]:\n狼人杀规则发你了',
			'Group chat "大厅" | From 陈屿 | Mentions 沈安 [you]:\n我觉得顾宁是狼人',
			'Group chat "大厅" | From 张三:\n今晚谁是狼人？',
		].join('\n\n'),
		'History search | 1 match\n\nGroup chat "大厅" | From 陈屿 | Mentions 沈安 [you]:\n我觉得顾宁是狼人',
		'History search | 2 matches | Showing 1\n\nGroup chat "大厅" | From 沈安 [you]:\n天亮了',
		'History search | No matches\n\nOnly earlier content no longer visible in your current context is searched.\nContent still visible in your context is excluded.',
	]);
	await runtime.close();
});

test('查历史：工具名用于匹配，参数独立截断，自己的输出、工具错误和后台结果分别标识', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const runId = runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'completed', 0)`, memberId).lastId;
	const requestId = runtime.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'completed', 0)`, runId).lastId;
	const args = JSON.stringify({ path: '文稿.txt' });
	runtime.timeline.appendModelOutputs(memberId, requestId, [
		{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '核对文件' }] },
		{ type: 'function_call', name: 'write_file', call_id: 'c1', arguments: args },
	]);
	runtime.timeline.appendToolResult(memberId, requestId, { name: 'write_file', callId: 'c1', isError: true, output: '缺少正文' });
	runtime.timeline.appendTaskResult(memberId, { taskId: 'B_X', toolName: 'shell', status: 'completed', output: '[exit code 2]' }, false);
	leaveContext(runtime, memberId);
	const context = { memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const search = async (filter: object) => {
		const result = await runtime.tools.get('search_history')!.execute(context, { order: 'oldest', ...filter }) as ISearchResult;
		return result.entries.map(item => item.text);
	};
	assert.deepEqual(await search({}), [
		'Your direct output:\n核对文件', `Tool call | write_file\n${args}`, 'Tool result | write_file | Error\n缺少正文',
		'Background task | B_X | Tool shell | Finished\nOutput:\n[exit code 2]',
	]);
	assert.deepEqual(await search({ keywords: ['write_file', '文稿'], max_chars_per_entry: 7 }), [
		`Tool call | write_file\n${args.slice(0, 7)}... [Truncated. Original length: ${args.length} characters]`,
	]);
});

test('查历史分批扫：每批只扫一条消息、一条时间线时，结果和一次扫完一样', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const other = addAi(runtime, '陈屿');
	const group = runtime.groups.create(human.memberId, '大厅', [host.memberId, other.memberId]);
	for (const text of ['狼人一', '平民', '狼人二']) runtime.messages.send(human.memberId, { kind: 'group', groupId: group.groupId }, text);
	// 看不到的消息夹在中间：别人之间的私聊。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: other.memberId }, '狼人是谁');
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '狼人三');
	runtime.timeline.appendUserInput(host.memberId, { text: '狼人四' });
	leaveContext(runtime, host.memberId);
	const context = { memberId: host.memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const whole = runtime.tools.get('search_history')!;
	const batched = createSearchHistoryTool(runtime.messages, runtime.timeline, new Describer(runtime.members, runtime.groups), { messageSpan: 1, timelineItems: 1 });
	for (const args of [{ keywords: ['狼人'] }, { keywords: ['狼人'], order: 'oldest', limit: 2 }, {}, { conversation: group.groupId }]) {
		assert.deepEqual(await batched.execute(context, args), await whole.execute(context, args));
	}
	assert.equal((await batched.execute(context, { keywords: ['狼人'] })).total, 4);
	await runtime.close();
});

test('查历史：每条默认返回全文，合计最多 2.5 万字，放不下的整条不返回并注明；max_chars_per_entry 截取每条；第一条就超过时只截这一条', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const direct = { kind: 'direct', memberId: host.memberId } as const;
	for (const index of [1, 2, 3]) runtime.messages.send(human.memberId, direct, `长文${index} ${'字'.repeat(12_000)}`);
	runtime.messages.send(human.memberId, direct, `超长 ${'字'.repeat(29_000)}`);
	leaveContext(runtime, host.memberId);
	const context = { memberId: host.memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const tool = runtime.tools.get('search_history')!;
	const search = (args: Record<string, unknown>) => tool.execute(context, args) as Promise<ISearchResult>;

	const whole = await search({ keywords: ['长文'] });
	assert.deepEqual([whole.total, whole.entries.length, whole.omitted], [3, 2, 1]);
	assert.ok(whole.entries.every(entry => entry.text.endsWith('字'.repeat(12_000))));
	assert.match(tool.format!(whole) as string, /\n\n\[1 more entry omitted due to the 25,000-character limit\]\nNarrow the search, reduce limit, or set max_chars_per_entry\.$/);

	const heads = await search({ keywords: ['长文'], max_chars_per_entry: 10 });
	assert.equal(heads.omitted, 0);
	assert.deepEqual(heads.entries.map(entry => entry.text.split('\n')[1]),[3, 2, 1].map(index => `长文${index} ${'字'.repeat(6)}... [Truncated. Original length: 12,004 characters]`));

	const huge = await search({ keywords: ['超长'] });
	assert.deepEqual([huge.entries.length, huge.omitted], [1, 0]);
	assert.ok(huge.entries[0]!.text.endsWith('... [Truncated. Original length: 29,003 characters]') && huge.entries[0]!.text.length < 25_100);
	await assert.rejects(search({ max_chars_per_entry: 0 }), /max_chars_per_entry must be a positive integer/);
	await runtime.close();
});

const CHICAGO = 'America/Chicago';
const at = (iso: string) => Date.parse(iso);

test('时间范围的一端按给的时区算：开始是这一段的第一刻，结束是最后一刻，省略的秒或时刻算在这一段里', () => {
	assert.equal(timeBoundary('2026-11-05 10:02', false, CHICAGO), at('2026-11-05T16:02:00Z'));
	assert.equal(timeBoundary('2026-11-05 10:02', true, CHICAGO), at('2026-11-05T16:03:00Z') - 1);
	assert.equal(timeBoundary('2026-11-05 10:02:15', true, CHICAGO), at('2026-11-05T16:02:16Z') - 1);
	assert.equal(timeBoundary('2026-11-05', false, 'Asia/Shanghai'), at('2026-11-04T16:00:00Z'));
	assert.equal(timeBoundary('2026-11-05', true, 'Asia/Shanghai'), at('2026-11-05T16:00:00Z') - 1);
	assert.equal(timeBoundary('2026-02-30', false, CHICAGO), undefined);
	assert.equal(timeBoundary('2026-11-05 24:00', false, CHICAGO), undefined);
	assert.equal(timeBoundary('2026/11/05', false, CHICAGO), undefined);
});

test('夏令时：出现两次的时刻开始按第一次、结束按第二次；跳过的时刻开始从切换起、结束到切换前为止；一天按实际长短算', () => {
	// 2026-11-01 两点往回拨到一点，01:30 先按 UTC-05:00 出现一次，再按 UTC-06:00 出现一次。
	assert.equal(timeBoundary('2026-11-01 01:30', false, CHICAGO), at('2026-11-01T06:30:00Z'));
	assert.equal(timeBoundary('2026-11-01 01:30', true, CHICAGO), at('2026-11-01T07:31:00Z') - 1);
	// 这一天有 25 小时。
	assert.equal(timeBoundary('2026-11-01', true, CHICAGO)! - timeBoundary('2026-11-01', false, CHICAGO)!, 25 * 3_600_000 - 1);
	// 2027-03-14 两点往前拨到三点，02:30 不存在，切换在 UTC 08:00。
	assert.equal(timeBoundary('2027-03-14 02:30', false, CHICAGO), at('2027-03-14T08:00:00Z'));
	assert.equal(timeBoundary('2027-03-14 02:30', true, CHICAGO), at('2027-03-14T08:00:00Z') - 1);
	assert.equal(timeBoundary('2027-03-14 03:00', false, CHICAGO), at('2027-03-14T08:00:00Z'));
});

test('查历史按给的时区：结果的时间按它写，开头写一次时区；几条偏移不同时每条带自己的偏移；不认识的时区报错', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const send = (text: string, sentAt: number) => {
		const message = runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		runtime.db.run('UPDATE messages SET sent_at = ? WHERE message_id = ?', sentAt, message.messageId);
	};
	send('第一次一点半', at('2026-11-01T06:30:00Z'));
	send('第二次一点半', at('2026-11-01T07:30:00Z'));
	send('上午十点', at('2026-11-01T16:00:00Z'));
	leaveContext(runtime, host.memberId);
	const context = { memberId: host.memberId, workingDirectory: process.cwd(), signal: new AbortController().signal };
	const search = async (args: object) => (await runtime.tools.call(context, 'search_history', JSON.stringify(args))).output.replace(/ \(M_[A-Z0-9]{4}\)/g, '');

	// 01:30 当结束时间也包含第二次的 01:30。
	assert.equal(await search({ start_time: '2026-11-01 01:30', end_time: '2026-11-01 01:30', timezone: CHICAGO, order: 'oldest' }), [
		'History search | 2 matches\nTime zone: America/Chicago',
		'[2026-11-01 01:30:00 UTC-05:00] Direct message | From 张三 | To 沈安 [you]:\n第一次一点半',
		'[2026-11-01 01:30:00 UTC-06:00] Direct message | From 张三 | To 沈安 [you]:\n第二次一点半',
	].join('\n\n'));
	assert.equal(await search({ start_time: '2026-11-01 10:00', end_time: '2026-11-01 10:00', timezone: CHICAGO }),
		'History search | 1 match\nTime zone: America/Chicago (UTC-06:00)\n\n[2026-11-01 10:00:00] Direct message | From 张三 | To 沈安 [you]:\n上午十点');
	// 同一时刻按别的时区写。
	assert.equal(await search({ start_time: '2026-11-02', end_time: '2026-11-02', timezone: 'Asia/Shanghai' }),
		'History search | 1 match\nTime zone: Asia/Shanghai (UTC+08:00)\n\n[2026-11-02 00:00:00] Direct message | From 张三 | To 沈安 [you]:\n上午十点');
	const result = await runtime.tools.call(context, 'search_history', JSON.stringify({ timezone: 'Mars/Base' }));
	assert.equal(result.isError, true);
	assert.match(result.output, /Unrecognized time zone "Mars\/Base"; it must be an IANA name/);
	await runtime.close();
});
