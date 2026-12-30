import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventHub } from '../common/events.ts';
import { Database } from '../database/database.ts';
import { Attachments } from '../messages/attachments.ts';
import { Resources } from '../resources/resources.ts';
import { temporaryDirectory } from '../testing.ts';
import { Timeline, type ISummary } from './timeline.ts';

const counts = { summaries: 0, messages: 1, thinking: 0, outputs: 0, calls: 0, events: 0 };

/** 每种时间线 kind 的最小合法 payload；形状检查写漏字段时，这条正常数据会被误降级成占位。 */
const valid: readonly { readonly kind: string; readonly payload: unknown; readonly messageId?: number; readonly requestId?: number }[] = [
	{ kind: 'message', payload: undefined, messageId: 1 },
	{ kind: 'group_event', payload: { type: 'added', groupId: 'G_1', groupName: '群', actorMemberId: null } },
	{ kind: 'model_output', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '输出' }] }, requestId: 1 },
	{ kind: 'tool_result', payload: { callId: 'c1', name: 'x', output: '结果', isError: false }, requestId: 1 },
	{ kind: 'task_result', payload: { taskId: 'B_1', toolName: 'x', status: 'completed', output: '完成' } },
	{ kind: 'terminal_event', payload: { terminalId: 'T_1', event: 'closed', request: null, waiting: false } },
	{ kind: 'external_event', payload: { source: 'x', meta: {}, text: '外部' } },
	{ kind: 'user_input', payload: { text: '直接输入', attachments: [] } },
	{ kind: 'reminder', payload: { reminderId: 'R_1', note: '提醒', time: '2026-01-01 00:00', timeZone: 'UTC', repeat: null, next: null, lateMs: 0 } },
	{ kind: 'summary', payload: { text: '摘要', keywords: [], anchorContentNumber: 1, startTime: 0, endTime: 0, rangeText: '', counts } satisfies ISummary },
	{ kind: 'omission', payload: { anchorContentNumber: 1, startTime: 0, endTime: 0, rangeText: '', count: 1 } },
	{ kind: 'memory_change', payload: { operations: [], length: 0 } },
	{ kind: 'pruning', payload: { counts } },
	{ kind: 'optimization', payload: { trigger: 'manual', status: 'completed', error: null, startedAt: 0, endedAt: 0, estimate: { before: 0, after: 0 }, requests: [] } },
	{ kind: 'change_notice', payload: { text: '说明', brief: '说明' } },
	{ kind: 'plan', payload: { items: [{ text: '计划', status: 'pending' }] } },
];

test('每种 kind 的最小合法 payload 都保持原 kind，不会被误降级成占位', t => {
	const db = Database.open(':memory:', new EventHub());
	const directory = temporaryDirectory(t);
	const timeline = new Timeline(db, new EventHub(), new Attachments(db, new Resources(directory)));
	t.after(() => db.close());
	db.run("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	db.run("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_H', 'H', 'human', 0)");
	db.run("INSERT INTO messages (message_id, conversation_key, sender_member_id, direct_member_id, text, sent_at) VALUES (1, 'direct:M_H:M_A', 'M_H', 'M_A', '消息', 0)");
	const runId = db.run("INSERT INTO runs (member_id, kind, status, started_at) VALUES ('M_A', 'response', 'completed', 0)").lastId;
	db.run(
		"INSERT INTO model_requests (request_id, run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (1, ?, 'response', 'test', 'fake', 0, 'completed', 0)",
		runId,
	);
	valid.forEach((entry, index) => {
		db.run(
			'INSERT INTO timeline_items (item_id, content_number, member_id, kind, message_id, request_id, payload_json, wakes, context_state, created_at) VALUES (?, ?, \'M_A\', ?, ?, ?, ?, 0, \'visible\', 0)',
			index + 1, index + 1, entry.kind, entry.messageId ?? null, entry.requestId ?? null, entry.payload === undefined ? null : JSON.stringify(entry.payload),
		);
	});

	const items = timeline.all('M_A');
	assert.deepEqual(items.map(item => item.kind), valid.map(entry => entry.kind));
	const placeholder = '[unreadable history]';
	for (const item of items) assert.equal(JSON.stringify(item).includes(placeholder), false, `${item.kind} 不应被降级`);
});

test('翻页不把一次压缩的记录和卡片切开', t => {
	const db = Database.open(':memory:', new EventHub());
	const directory = temporaryDirectory(t);
	const timeline = new Timeline(db, new EventHub(), new Attachments(db, new Resources(directory)));
	t.after(() => db.close());
	db.run("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	for (let index = 0; index < 10; index++) timeline.appendUserInput('M_A', { text: `前 ${index}` });
	timeline.appendOptimization('M_A', { trigger: 'manual', status: 'completed', error: null, startedAt: 0, endedAt: 0, estimate: { before: 0, after: 0 }, requests: [] });
	timeline.appendMemoryChange('M_A', { operations: [], length: 0 });
	timeline.appendSummary('M_A', { text: '摘要', keywords: [], anchorContentNumber: 1, startTime: 0, endTime: 0, rangeText: '', counts });
	timeline.appendPruning('M_A', { counts });
	timeline.appendPlan('M_A', [{ text: '计划', status: 'pending' }]);
	for (let index = 0; index < 10; index++) timeline.appendUserInput('M_A', { text: `后 ${index}` });
	// 第 11–15 条是一次压缩：记录、记忆修改、摘要、删除、放回的计划。
	assert.deepEqual(timeline.list('M_A', { afterItemId: 10, limit: 1 }).map(item => item.kind), ['optimization', 'memory_change', 'summary', 'pruning', 'plan']);
	// 页首正好是最后一张卡片（计划）时也补到记录。
	assert.deepEqual(timeline.list('M_A', { beforeItemId: 16, limit: 1 }).map(item => item.kind), ['optimization', 'memory_change', 'summary', 'pruning', 'plan']);
	assert.deepEqual(timeline.list('M_A', { beforeItemId: 16, limit: 2 }).map(item => item.kind), ['optimization', 'memory_change', 'summary', 'pruning', 'plan']);
	// 没落在压缩块里的页不多补。
	assert.deepEqual(timeline.list('M_A', { beforeItemId: 10, limit: 3 }).map(item => item.kind), ['user_input', 'user_input', 'user_input']);
	assert.deepEqual(timeline.list('M_A', { afterItemId: 15, limit: 2 }).map(item => item.kind), ['user_input', 'user_input']);
});

test('压缩块跨过 100 条时分批补齐', t => {
	const db = Database.open(':memory:', new EventHub());
	const directory = temporaryDirectory(t);
	const timeline = new Timeline(db, new EventHub(), new Attachments(db, new Resources(directory)));
	t.after(() => db.close());
	db.run("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	for (let index = 0; index < 5; index++) timeline.appendUserInput('M_A', { text: `前 ${index}` });
	timeline.appendOptimization('M_A', { trigger: 'manual', status: 'completed', error: null, startedAt: 0, endedAt: 0, estimate: { before: 0, after: 0 }, requests: [] });
	for (let index = 0; index < 130; index++) timeline.appendSummary('M_A', { text: `摘要 ${index}`, keywords: [], anchorContentNumber: 1, startTime: 0, endTime: 0, rangeText: '', counts });
	for (let index = 0; index < 5; index++) timeline.appendUserInput('M_A', { text: `后 ${index}` });
	// 第 6 条是记录，7–136 是 130 张摘要卡片，137–141 是普通内容。
	const older = timeline.list('M_A', { beforeItemId: 141, limit: 100 });
	assert.equal(older[0]!.itemId, 6);
	assert.equal(older[0]!.kind, 'optimization');
	assert.equal(older.length, 135);
	const newer = timeline.list('M_A', { afterItemId: 6, limit: 100 });
	assert.equal(newer.length, 130);
	assert.equal(newer.every(item => item.kind === 'summary'), true);
	assert.equal(newer.at(-1)!.itemId, 136);
});

test('完整上下文与形状查询共用领取边界，直接输入只解析一次，损坏附件保留原序号', t => {
	const db = Database.open(':memory:', new EventHub());
	t.after(() => db.close());
	const attachments = new Attachments(db, new Resources(temporaryDirectory(t)));
	const timeline = new Timeline(db, new EventHub(), attachments);
	db.run("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	const file = attachments.save('example.txt', Buffer.from('test'));
	const first = timeline.appendUserInput('M_A', { text: '待替代' });
	const last = timeline.appendUserInput('M_A', { text: '已领取' });
	const payload = JSON.stringify({ text: '正文🙂', attachments: [false, 'missing', file.attachmentId] });
	db.run('UPDATE timeline_items SET payload_json = ? WHERE item_id = ?', payload, last.itemId);
	timeline.appendUserInput('M_A', { text: '尚未领取' });
	const replacement = timeline.omit('M_A', [first]);
	const notice = timeline.appendChangeNotice('M_A', { text: '新说明', brief: '说明', parts: [] });
	const parse = t.mock.method(JSON, 'parse');
	const { rows, items } = timeline.inContext('M_A', last.itemId);
	parse.mock.restore();
	assert.equal(parse.mock.calls.filter(call => call.arguments[0] === payload).length, 1);
	const ids = rows.map(row => row.item_id);
	assert.deepEqual(ids, [last.itemId, replacement, notice]);
	assert.deepEqual(ids, timeline.inContextShape('M_A', last.itemId).map(row => row.item_id));
	const item = items.get(last.itemId);
	assert.ok(item?.kind === 'user_input');
	assert.equal(item.input.text, '正文🙂');
	assert.deepEqual(item.input.attachments.map(a => a.attachmentId), ['', 'missing', file.attachmentId]);
	assert.equal(item.input.attachments[2]!.path, file.path);
	for (const invalid of ['{', 'null', '{"text":7,"attachments":false}']) {
		db.run('UPDATE timeline_items SET payload_json = ? WHERE item_id = ?', invalid, last.itemId);
		const damaged = timeline.get('M_A', last.itemId);
		assert.ok(damaged?.kind === 'user_input');
		assert.deepEqual(damaged.input, { text: '[unreadable history]', attachments: [] });
	}
});
