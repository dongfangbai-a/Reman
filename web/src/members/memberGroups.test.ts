import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IMember, IMemberSection } from '../api/types.ts';
import { UNSECTIONED_GROUP, groupMembers } from './memberGroups.ts';

const member = (memberId: string): IMember => ({ memberId, name: memberId }) as IMember;
const section = (sectionId: string, memberIds: string[]): IMemberSection => ({ sectionId, name: sectionId, memberIds });

test('按分组先后分组，最后是未分组；分组里没有候选成员的不返回', () => {
	const members = [member('a'), member('b'), member('c'), member('d')];
	const sections = [section('L1', ['a', 'x']), section('L2', ['x']), section('L3', ['b']), section('L4', ['c'])];
	assert.deepEqual(
		groupMembers(members, sections)?.map(group => ({ key: group.key, name: group.name, ids: group.members.map(item => item.memberId) })),
		[{ key: 'L1', name: 'L1', ids: ['a'] }, { key: 'L3', name: 'L3', ids: ['b'] }, { key: 'L4', name: 'L4', ids: ['c'] }, { key: UNSECTIONED_GROUP, name: '未分组', ids: ['d'] }],
	);
});

test('没有分组时返回 undefined（照旧平铺）；有分组但候选全在分组里时没有未分组那一组', () => {
	const members = [member('a'), member('b')];
	assert.equal(groupMembers(members, []), undefined);
	assert.deepEqual(groupMembers(members, [section('L1', ['a']), section('L2', ['b'])])?.map(group => group.key), ['L1', 'L2']);
	assert.deepEqual(groupMembers([member('d')], [section('L1', ['a'])])?.map(group => group.key), [UNSECTIONED_GROUP]);
	assert.deepEqual(groupMembers([], [section('L1', ['a'])]), []);
});
