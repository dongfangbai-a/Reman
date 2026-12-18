import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IConversationSummary } from '../api/types.ts';
import { sortConversations } from './conversationSort.ts';

function conversation(name: string, kind: 'direct' | 'group', id: string): IConversationSummary {
	return { target: kind === 'direct' ? { kind, memberId: id } : { kind, groupId: id }, name, readonly: false, lastMessage: undefined, unreadCount: 0, mentionCount: 0 };
}

const list = [
	conversation('张三', 'direct', 'M_B'),
	conversation('安澜', 'group', 'G_A'),
	conversation('李四', 'direct', 'M_A'),
];

test('对话排序：按最新消息保留服务端给的原顺序，不按名字重排', () => {
	assert.deepEqual(sortConversations(list, 'recent').map(item => item.name), ['张三', '安澜', '李四']);
	assert.notEqual(sortConversations(list, 'recent'), list);
});

test('对话排序：按名字按中文读音排，不改原数组', () => {
	assert.deepEqual(sortConversations(list, 'name').map(item => item.name), ['安澜', '李四', '张三']);
	assert.deepEqual(list.map(item => item.name), ['张三', '安澜', '李四']);
});
