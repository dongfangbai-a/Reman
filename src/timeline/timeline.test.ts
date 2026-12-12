import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventHub } from '../common/events.ts';
import { Database } from '../database/database.ts';
import { Attachments } from '../messages/attachments.ts';
import { promptText } from '../prompts/index.ts';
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
	const placeholder = promptText().unreadable;
	for (const item of items) assert.equal(JSON.stringify(item).includes(placeholder), false, `${item.kind} 不应被降级`);
});
