import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	averageTokens, bucketLabel, bucketRangeLabel, deltaText, formatUsageTokens, hitRate, outputShare, percentDelta, pointsDelta,
	successRate, tokenShare, totalTokens, uncachedInput, weekdayNameOf,
} from './helpers.ts';

test('用量文案计算：合计、命中率、成功率、占比和平均，分母为 0 返回 null', () => {
	const totals = { requests: 3, failedRequests: 1, inputTokens: 1000, cachedTokens: 250, outputTokens: 100 };
	assert.equal(totalTokens(totals), 1100);
	assert.equal(uncachedInput(totals), 750);
	assert.equal(hitRate(totals), 0.25);
	assert.equal(successRate(totals), 0.75);
	assert.equal(averageTokens(1100, 3), 1100 / 3);
	assert.equal(outputShare(totals), 100 / 1100);
	assert.equal(tokenShare({ inputTokens: 50, outputTokens: 50 }, totals), 100 / 1100);
	assert.equal(hitRate({ inputTokens: 0, cachedTokens: 0 }), null);
	assert.equal(successRate({ requests: 0, failedRequests: 0 }), null);
	assert.equal(averageTokens(0, 0), null);
	assert.equal(outputShare({ inputTokens: 0, outputTokens: 0 }), null);
	assert.equal(tokenShare({ inputTokens: 10, outputTokens: 0 }, { inputTokens: 0, outputTokens: 0 }), 0);
});

test('用量文案计算：环比、百分点和带符号文本', () => {
	assert.equal(percentDelta(150, 100), 50);
	assert.equal(percentDelta(50, 100), -50);
	assert.equal(percentDelta(10, 0), null);
	assert.equal(pointsDelta(0.5, 0.25), 25);
	assert.equal(pointsDelta(null, 0.25), null);
	assert.equal(deltaText(12.345, 'percent'), '+12.3%');
	assert.equal(deltaText(-25, 'percent'), '-25%');
	assert.equal(deltaText(0, 'percent'), '0%');
	assert.equal(deltaText(1.26, 'points'), '+1.3 百分点');
	assert.equal(deltaText(-0.04, 'points'), '0 百分点');
});

test('分桶标签和范围：按传入时区格式化日/周/月/年', () => {
	assert.equal(bucketLabel(Date.UTC(2026, 11, 17, 6), 'day', 'America/Chicago'), '12/17');
	assert.equal(bucketLabel(Date.UTC(2026, 0, 1, 6), 'month', 'America/Chicago'), '2026/1');
	assert.equal(bucketLabel(Date.UTC(2026, 0, 1, 6), 'year', 'America/Chicago'), '2026');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 11, 17, 6), Date.UTC(2026, 11, 18, 6), 'day', 'America/Chicago'), '2026 年 12 月 17 日');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 11, 14, 6), Date.UTC(2026, 11, 21, 6), 'week', 'America/Chicago'), '12 月 14 日 – 12 月 20 日');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 0, 1, 6), Date.UTC(2026, 1, 1, 6), 'month', 'America/Chicago'), '2026 年 1 月');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 0, 1, 6), Date.UTC(2027, 0, 1, 6), 'year', 'America/Chicago'), '2026 年');
});

test('用量数字：十亿以上写成 B，以下沿用 k、M，不会出现 1000M', () => {
	assert.equal(formatUsageTokens(999), '999');
	assert.equal(formatUsageTokens(41_200), '41.2k');
	assert.equal(formatUsageTokens(32_907_512), '32.9M');
	assert.equal(formatUsageTokens(999_949_999), '999.9M');
	assert.equal(formatUsageTokens(999_950_000), '1.00B');
	assert.equal(formatUsageTokens(6_932_500_000), '6.93B');
	assert.equal(formatUsageTokens(12_340_000_000), '12.3B');
	assert.equal(formatUsageTokens(123_400_000_000), '123B');
});

test('星期几按传入时区算', () => {
	assert.equal(weekdayNameOf(Date.UTC(2026, 11, 17, 6), 'America/Chicago'), '周四');
	assert.equal(weekdayNameOf(Date.UTC(2026, 11, 18, 6), 'America/Chicago'), '周五');
	assert.equal(weekdayNameOf(Date.UTC(2026, 11, 18, 6), 'Asia/Shanghai'), '周五');
	assert.equal(weekdayNameOf(Date.UTC(2026, 11, 20, 6), 'America/Chicago'), '周日');
});
