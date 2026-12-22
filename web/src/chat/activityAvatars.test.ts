import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrangeActivityAvatars, MAX_ACTIVITY_AVATARS } from './activityAvatars.ts';

const row = (memberId: string) => ({ member: { memberId } });

test('运行头像：当前文案成员固定放最右，其余成员在左侧', () => {
	const rows = [row('A'), row('B')];
	assert.deepEqual(arrangeActivityAvatars(rows, 'A').avatars.map(item => item.member.memberId), ['B', 'A']);
	assert.equal(arrangeActivityAvatars(rows, 'A').extra, 0);
});

test('运行头像：不超过 4 个时全部显示，不出现 +N', () => {
	for (let count = 1; count <= MAX_ACTIVITY_AVATARS; count++) {
		const rows = Array.from({ length: count }, (_, index) => row(`M${index}`));
		const arranged = arrangeActivityAvatars(rows, `M${count - 1}`);
		assert.equal(arranged.avatars.length, count);
		assert.equal(arranged.extra, 0);
		assert.equal(arranged.avatars.at(-1)!.member.memberId, `M${count - 1}`);
	}
});

test('运行头像：超过 4 个时显示 4 个头像并给出 +N，文案成员不会被挤出', () => {
	for (const count of [5, 6, 9]) {
		const rows = Array.from({ length: count }, (_, index) => row(`M${index}`));
		for (const shownId of ['M0', 'M2', rows.at(-1)!.member.memberId]) {
			const arranged = arrangeActivityAvatars(rows, shownId);
			assert.equal(arranged.avatars.length, MAX_ACTIVITY_AVATARS);
			assert.equal(arranged.extra, count - MAX_ACTIVITY_AVATARS);
			assert.equal(arranged.avatars.at(-1)!.member.memberId, shownId);
			assert.equal(arranged.avatars.filter(item => item.member.memberId === shownId).length, 1);
			assert.equal(new Set(arranged.avatars.map(item => item.member.memberId)).size, MAX_ACTIVITY_AVATARS);
		}
	}
});
