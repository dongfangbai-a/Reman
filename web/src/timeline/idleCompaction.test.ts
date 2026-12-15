import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IIdleCompactionStatus } from '../api/types.ts';
import { countdownText, describeIdleCompaction } from './idleCompaction.ts';

const NOW = Date.UTC(2026, 10, 5, 20, 0);
const MINUTE = 60_000;
const DEFAULT = { label: '过期前整理', tone: 'on' };

function status(overrides: Partial<IIdleCompactionStatus> = {}): IIdleCompactionStatus {
	return { enabled: true, tokens: 200_000, idleMinutes: 55, chance: true, idleSince: NOW - 10 * MINUTE, outcome: null, ...overrides };
}

test('倒计时按分钟向上取整：不足 1 小时写「N分钟」，否则写「N时N分」；最少 1 分钟', () => {
	assert.equal(countdownText(45 * MINUTE), '45分钟');
	assert.equal(countdownText(45 * MINUTE + 1), '46分钟');
	assert.equal(countdownText(59 * MINUTE + 1), '1时0分');
	assert.equal(countdownText(60 * MINUTE), '1时0分');
	assert.equal(countdownText(115 * MINUTE), '1时55分');
	assert.equal(countdownText(119 * MINUTE + 30_000), '2时0分');
	assert.equal(countdownText(24 * 60 * MINUTE), '24时0分');
	// 到点之后、下一次检查之前：还是 1 分钟。
	assert.equal(countdownText(0), '1分钟');
	assert.equal(countdownText(-50_000), '1分钟');
});

test('没启用时弱化显示；启用后停止运行显示倒计时，运行中显示默认文字', () => {
	assert.deepEqual(describeIdleCompaction(status({ enabled: false }), NOW), { label: '过期前整理', tone: 'off' });
	assert.deepEqual(describeIdleCompaction(status(), NOW), { label: '45分钟', tone: 'on' });
	// 成员暂停时照常倒计时：到点发现暂停才作废。
	assert.deepEqual(describeIdleCompaction(status({ idleSince: NOW - 30 * MINUTE }), NOW), { label: '25分钟', tone: 'on' });
	assert.deepEqual(describeIdleCompaction(status({ idleSince: null }), NOW), DEFAULT);
});

test('正在整理显示「整理中」，整理成功显示「已整理」', () => {
	assert.deepEqual(describeIdleCompaction(status({ chance: false, idleSince: null, outcome: { kind: 'compacted', status: null, error: null } }), NOW), { label: '整理中', tone: 'on' });
	assert.deepEqual(describeIdleCompaction(status({ chance: false, idleSince: null, outcome: { kind: 'compacted', status: 'completed', error: null } }), NOW), { label: '已整理', tone: 'on' });
});

test('没有机会、到点没整理、出错或被停止：都显示默认文字', () => {
	// 运行时启动后还没运行过。
	assert.deepEqual(describeIdleCompaction(status({ chance: false, idleSince: null }), NOW), DEFAULT);
	for (const outcome of [
		{ kind: 'skipped', reason: 'off' },
		{ kind: 'skipped', reason: 'below' },
		{ kind: 'skipped', reason: 'paused' },
		{ kind: 'skipped', reason: 'missed' },
		{ kind: 'skipped', reason: 'late' },
		{ kind: 'compacted', status: 'failed', error: '模型服务返回 500' },
		{ kind: 'compacted', status: 'stopped', error: '已暂停' },
	] as const) {
		assert.deepEqual(describeIdleCompaction(status({ chance: false, idleSince: null, outcome }), NOW), DEFAULT);
	}
});
