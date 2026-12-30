import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	averageTokens, bucketClock, bucketLabel, bucketRangeLabel, deltaText, formatUsageTokens, hitRate, modelSpeedRows, outputShare, percentDelta, pointsDelta,
	successRate, timingCoverage, tokenShare, totalTokens, totalUsageValue, trendAxisLabels, uncachedInput, weekdayNameOf,
} from './helpers.ts';

test('用量文案计算：合计、命中率、成功率、占比和平均，分母为 0 返回 null', () => {
	const totals = { requests: 3, failedRequests: 1, inputTokens: 1000, cachedTokens: 250, outputTokens: 100, inputReports: 3, cachedReports: 3, outputReports: 3 };
	assert.equal(totalTokens(totals), 1100);
	assert.equal(totalUsageValue(totals), '1.1k');
	assert.equal(totalUsageValue({ ...totals, inputReports: 0, inputTokens: 0 }), '已知 100');
	assert.equal(totalUsageValue({ ...totals, inputReports: 0, outputReports: 0, inputTokens: 0, outputTokens: 0 }), '');
	assert.equal(totalUsageValue({ ...totals, inputTokens: 0, outputTokens: 0 }), '0');
	assert.equal(uncachedInput(totals), 750);
	assert.equal(hitRate(totals), 0.25);
	assert.equal(successRate(totals), 0.75);
	assert.equal(averageTokens(1100, 3), 1100 / 3);
	assert.equal(outputShare(totals), 100 / 1100);
	assert.equal(tokenShare({ inputTokens: 50, outputTokens: 50 }, totals), 100 / 1100);
	assert.equal(hitRate({ inputTokens: 0, cachedTokens: 0 }), null);
	assert.equal(hitRate({ ...totals, cachedReports: 2 }), null);
	assert.equal(successRate({ requests: 0, failedRequests: 0 }), null);
	assert.equal(averageTokens(0, 0), null);
	assert.equal(outputShare({ inputTokens: 0, outputTokens: 0 }), null);
	assert.equal(tokenShare({ inputTokens: 10, outputTokens: 0 }, { inputTokens: 0, outputTokens: 0 }), 0);
});

test('模型输出速度只算有效输出，按未舍入的速率降序排列，横条以最快模型为准', () => {
	const group = { model: 'm', requests: 10, inputTokens: 2000, cachedTokens: 500, outputTokens: 20000, inputReports: 10, cachedReports: 10, outputReports: 10 };
	const sample = { requests: 3, durationMs: 100000, outputTokens: 10000 };
	const groups = [
		{ ...group, key: 'a/m', provider: 'a', outputSpeed: sample },
		{ ...group, key: 'old/m', provider: 'old' },
		{ ...group, key: 'b/m', provider: 'b', outputSpeed: { ...sample, outputTokens: 10001 } },
		{ ...group, key: 'slow/m', provider: 'slow', outputSpeed: { ...sample, outputTokens: 1 } },
	];
	const rows = modelSpeedRows(groups);
	assert.deepEqual(rows.map(row => row.group.key), ['b/m', 'a/m', 'slow/m', 'old/m']);
	assert.deepEqual(rows.map(row => row.speed?.text), ['100.0 t/s', '100.0 t/s', '<0.1 t/s', undefined]);
	assert.equal(rows[0]?.fraction, 1);
	assert.equal(rows[1]?.fraction, 100 / 100.01);
	assert.equal(rows[1]?.speed?.requests, 3);
	assert.equal(rows[3]?.fraction, 0);
	assert.equal(groups[0]?.key, 'a/m');
	assert.deepEqual(modelSpeedRows([]), []);
	for (const invalid of [{ durationMs: 0 }, { requests: 0 }, { requests: 11 }, { outputTokens: 0 }]) {
		const [row] = modelSpeedRows([{ ...group, key: 'a/m', outputSpeed: { ...sample, ...invalid } }]);
		assert.equal(row?.speed, undefined);
		assert.equal(row?.fraction, 0);
	}
});

test('极少量计时或缺报也不把部分覆盖显示成零或全部', () => {
	assert.equal(timingCoverage(1, 50000), '<0.01%');
	assert.equal(timingCoverage(49999, 50000), '>99.99%');
	assert.equal(timingCoverage(1286, 1302), '98.77%');
	assert.equal(timingCoverage(10, 10), '100%');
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

test('分桶标签和范围：按小时显示月/日和钟点，跨零点时带上后一天', () => {
	assert.equal(bucketLabel(Date.UTC(2026, 11, 23, 12), 'hour', 'America/Chicago'), '12/23 06:00');
	assert.equal(bucketLabel(Date.UTC(2026, 11, 23, 5), 'hour', 'America/Chicago'), '12/22 23:00');
	assert.equal(bucketClock(Date.UTC(2026, 11, 23, 12), 'America/Chicago'), '06:00');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 11, 23, 12), Date.UTC(2026, 11, 23, 13), 'hour', 'America/Chicago'), '2026 年 12 月 23 日 06:00 – 07:00');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 11, 23, 5), Date.UTC(2026, 11, 23, 6), 'hour', 'America/Chicago'), '2026 年 12 月 22 日 23:00 – 12 月 23 日 00:00');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 11, 23, 18), Date.UTC(2026, 11, 23, 19), 'hour', 'Asia/Kolkata'), '2026 年 12 月 23 日 23:30 – 12 月 24 日 00:30');
	// 跨年带上年份。
	assert.equal(bucketRangeLabel(Date.UTC(2027, 0, 1, 5), Date.UTC(2027, 0, 1, 6), 'hour', 'America/Chicago'), '2026 年 12 月 31 日 23:00 – 2027 年 1 月 1 日 00:00');
});

test('小时标签：夏令时回拨那天重复的 01:00 带时区缩写区分', () => {
	// 芝加哥 2026-11-01 回拨：01:00 CDT 和 01:00 CST 各一桶。
	assert.equal(bucketLabel(Date.UTC(2026, 10, 1, 6), 'hour', 'America/Chicago'), '11/1 01:00 CDT');
	assert.equal(bucketLabel(Date.UTC(2026, 10, 1, 7), 'hour', 'America/Chicago'), '11/1 01:00 CST');
	assert.equal(bucketLabel(Date.UTC(2026, 10, 1, 8), 'hour', 'America/Chicago'), '11/1 02:00');
	assert.equal(bucketClock(Date.UTC(2026, 10, 1, 6), 'America/Chicago'), '01:00 CDT');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 10, 1, 6), Date.UTC(2026, 10, 1, 7), 'hour', 'America/Chicago'), '2026 年 11 月 1 日 01:00 CDT – 01:00 CST');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 10, 1, 7), Date.UTC(2026, 10, 1, 8), 'hour', 'America/Chicago'), '2026 年 11 月 1 日 01:00 CST – 02:00');
	assert.equal(bucketRangeLabel(Date.UTC(2026, 10, 1, 8), Date.UTC(2026, 10, 1, 9), 'hour', 'America/Chicago'), '2026 年 11 月 1 日 02:00 – 03:00');
});

test('趋势横轴保留实际首末时间，窄屏只写钟点，空序列和单柱不重复标签', () => {
	const points = Array.from({ length: 24 }, (_, i) => ({ start: Date.UTC(2026, 11, 28, 16 + i) }));
	const wide = trendAxisLabels(points, 'hour', 'UTC', 814);
	assert.deepEqual(wide[0], { index: 0, text: '12/28 16:00' });
	assert.deepEqual(wide.at(-1), { index: 23, text: '12/29 15:00' });
	assert.deepEqual(trendAxisLabels(points, 'hour', 'UTC', 284).at(-1), { index: 23, text: '15:00' });
	assert.deepEqual(trendAxisLabels(points.slice(-1), 'hour', 'UTC', 284), [{ index: 0, text: '15:00' }]);
	assert.deepEqual(trendAxisLabels([], 'hour', 'UTC', 284), []);
});

test('趋势横轴的刻度按柱心间距避让，给回拨时的时区后缀留出空间', () => {
	const points = Array.from({ length: 24 }, (_, i) => ({ start: Date.UTC(2026, 10, 1, i - 16) }));
	const labels = trendAxisLabels(points.slice(-10), 'hour', 'UTC', 469);
	assert.ok(labels.length >= 3 && labels.length < 6);
	assert.equal(labels.at(-1)?.index, 9);
	const dst = trendAxisLabels(points, 'hour', 'America/Chicago', 284);
	assert.deepEqual(dst.at(-1), { index: 23, text: '01:00 CST' });
	assert.ok(dst.length < trendAxisLabels(points, 'hour', 'UTC', 284).length);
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
