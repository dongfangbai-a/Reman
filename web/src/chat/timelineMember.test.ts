import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forgetTimelineMember, rememberTimelineMember, resolveTimelineMember } from './timelineMember.ts';

const member = (type: 'ai' | 'human', purged: boolean, deleted = false) => ({ type, purged, deleted });
const lookup = (members: Readonly<Record<string, { type: 'ai' | 'human'; purged: boolean; deleted?: boolean }>>) => (memberId: string) => members[memberId];

test('时间线成员：按视角和对话保存，同一群聊不同视角互不影响，清除只动当前 key', () => {
	const keyA = 'M_A|G:G1';
	const keyB = 'M_B|G:G1';
	assert.notEqual(keyA, keyB);
	let map = rememberTimelineMember({}, keyA, 'M_1');
	map = rememberTimelineMember(map, keyB, 'M_2');
	assert.deepEqual(map, { [keyA]: 'M_1', [keyB]: 'M_2' });
	assert.equal(rememberTimelineMember(map, keyA, 'M_1'), map);
	const cleared = forgetTimelineMember(map, keyA);
	assert.deepEqual(cleared, { [keyB]: 'M_2' });
	assert.equal(forgetTimelineMember(cleared, keyA), cleared);
	assert.equal(map[keyA], 'M_1');
});

test('时间线成员：有效 AI 直接恢复，被删除但未 purged 仍保留', () => {
	const stored = 'M_1';
	let resolved = resolveTimelineMember(stored, 'M_FALLBACK', lookup({ [stored]: member('ai', false) }), true);
	assert.deepEqual(resolved, { memberId: stored, clearStored: false });
	// 被删除但还能恢复的 AI 仍可看时间线，不按 deleted 清掉。
	resolved = resolveTimelineMember(stored, 'M_FALLBACK', lookup({ [stored]: member('ai', false, true) }), true);
	assert.deepEqual(resolved, { memberId: stored, clearStored: false });
});

test('时间线成员：无效、非 AI 或已 purged 时当次渲染回退默认并标记清除', () => {
	const candidates: readonly Readonly<Record<string, { type: 'ai' | 'human'; purged: boolean; deleted?: boolean }>>[] = [
		{},
		{ M_1: member('human', false) },
		{ M_1: member('ai', true) },
	];
	for (const candidate of candidates) {
		assert.deepEqual(resolveTimelineMember('M_1', 'M_FALLBACK', lookup(candidate), true), { memberId: 'M_FALLBACK', clearStored: true });
	}
	assert.deepEqual(resolveTimelineMember('M_1', undefined, lookup({}), true), { memberId: undefined, clearStored: true });
});

test('时间线成员：没有保存值时用默认回退；成员表未加载时先保留不清理', () => {
	assert.deepEqual(resolveTimelineMember(undefined, 'M_FALLBACK', lookup({}), false), { memberId: 'M_FALLBACK', clearStored: false });
	assert.deepEqual(resolveTimelineMember(undefined, undefined, lookup({}), true), { memberId: undefined, clearStored: false });
	assert.deepEqual(resolveTimelineMember('M_1', 'M_FALLBACK', lookup({}), false), { memberId: 'M_1', clearStored: false });
});

test('时间线成员：切换视角再切回、卸载重挂和关闭再打开时从保存映射恢复', () => {
	const keyA = 'M_A|G:G1';
	const keyB = 'M_B|G:G1';
	let map = rememberTimelineMember({}, keyA, 'M_1');
	map = rememberTimelineMember(map, keyB, 'M_2');
	const members = lookup({ M_1: member('ai', false), M_2: member('ai', false), M_3: member('ai', false) });
	assert.equal(resolveTimelineMember(map[keyA], 'M_3', members, true).memberId, 'M_1');
	assert.equal(resolveTimelineMember(map[keyB], 'M_3', members, true).memberId, 'M_2');
	// 关闭再打开栏、或组件卸载重挂后仍从同一份保存值读取。
	assert.equal(resolveTimelineMember(map[keyA], undefined, members, true).memberId, 'M_1');
});
