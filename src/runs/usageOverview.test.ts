import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageBuckets, usageWindow } from './usageOverview.ts';

const CHICAGO = 'America/Chicago';

test('用量窗口：7d/30d 按本地日历计算当前和上一周期，all 没有边界', () => {
	const now = Date.UTC(2026, 11, 23, 12, 34, 56, 789);
	const week = usageWindow('7d', CHICAGO, now);
	assert.deepEqual(week, {
		since: Date.UTC(2026, 11, 17, 6, 0, 0, 0),
		until: now,
		previousSince: Date.UTC(2026, 11, 10, 6, 0, 0, 0),
		previousUntil: Date.UTC(2026, 11, 16, 12, 34, 56, 789),
	});
	// 30d 跨过 11 月 1 日夏令时结束：10 月 25 日 00:00 是 UTC-5，11 月 24 日 00:00 已是 UTC-6。
	const month = usageWindow('30d', CHICAGO, now);
	assert.deepEqual(month, {
		since: Date.UTC(2026, 10, 24, 6, 0, 0, 0),
		until: now,
		previousSince: Date.UTC(2026, 9, 25, 5, 0, 0, 0),
		previousUntil: Date.UTC(2026, 10, 23, 12, 34, 56, 789),
	});
	assert.deepEqual(usageWindow('all', CHICAGO, now), { since: null, until: null, previousSince: null, previousUntil: null });
});

test('用量窗口：today 从本地零点开始，24h 从当前整点往前 23 小时；上一周期对应前一窗口', () => {
	const now = Date.UTC(2026, 11, 23, 12, 34, 56, 789); // 芝加哥 12-23 06:34:56.789
	assert.deepEqual(usageWindow('today', CHICAGO, now), {
		since: Date.UTC(2026, 11, 23, 6, 0, 0, 0),
		until: now,
		previousSince: Date.UTC(2026, 11, 22, 6, 0, 0, 0),
		previousUntil: Date.UTC(2026, 11, 22, 12, 34, 56, 789),
	});
	assert.deepEqual(usageWindow('24h', CHICAGO, now), {
		since: Date.UTC(2026, 11, 22, 13, 0, 0, 0),
		until: now,
		previousSince: Date.UTC(2026, 11, 21, 13, 0, 0, 0),
		previousUntil: Date.UTC(2026, 11, 22, 12, 34, 56, 789),
	});
});

test('用量分桶：today 和 24h 按小时分桶，夏令时回拨那天 today 有 25 个小时桶', () => {
	const now = Date.UTC(2026, 11, 23, 12, 34, 56, 789);
	const today = usageBuckets('today', CHICAGO, now, usageWindow('today', CHICAGO, now), null, 'auto');
	assert.equal(today.granularity, 'hour');
	assert.equal(today.buckets.length, 7); // 00:00 到 06:00
	assert.equal(today.buckets[0]!.start, Date.UTC(2026, 11, 23, 6, 0, 0, 0));
	assert.equal(today.buckets.at(-1)!.end, Date.UTC(2026, 11, 23, 13, 0, 0, 0));
	assert.ok(today.buckets.every(bucket => bucket.end - bucket.start === 60 * 60 * 1000));

	const day = usageBuckets('24h', CHICAGO, now, usageWindow('24h', CHICAGO, now), null, 'auto');
	assert.equal(day.granularity, 'hour');
	assert.equal(day.buckets.length, 24);
	assert.equal(day.buckets[0]!.start, Date.UTC(2026, 11, 22, 13, 0, 0, 0));
	assert.equal(day.buckets.at(-1)!.end, Date.UTC(2026, 11, 23, 13, 0, 0, 0));

	// 夏令时回拨那天（2026-11-01 芝加哥）：01:00 出现两次，today 到 23:30 有 25 个小时桶。
	const fallNow = Date.UTC(2026, 10, 2, 5, 30, 0, 0); // 芝加哥 11-01 23:30 CST
	const fallToday = usageBuckets('today', CHICAGO, fallNow, usageWindow('today', CHICAGO, fallNow), null, 'auto');
	assert.equal(fallToday.granularity, 'hour');
	assert.equal(fallToday.buckets.length, 25);
	assert.equal(fallToday.buckets[1]!.start, Date.UTC(2026, 10, 1, 6, 0, 0, 0)); // 01:00 CDT
	assert.equal(fallToday.buckets[2]!.start, Date.UTC(2026, 10, 1, 7, 0, 0, 0)); // 01:00 CST
	assert.equal(fallToday.buckets.at(-1)!.start, Date.UTC(2026, 10, 2, 5, 0, 0, 0)); // 23:00 CST
	// 24h 回拨当晚也是 24 个桶：从当前整点往前数 23 个小时。
	const fallDay = usageBuckets('24h', CHICAGO, fallNow, usageWindow('24h', CHICAGO, fallNow), null, 'auto');
	assert.equal(fallDay.buckets.length, 24);
	assert.equal(fallDay.buckets[0]!.start, Date.UTC(2026, 10, 1, 6, 0, 0, 0)); // 01:00 CDT
	assert.equal(fallDay.buckets.at(-1)!.start, Date.UTC(2026, 10, 2, 5, 0, 0, 0)); // 23:00 CST

	// 其他范围显式要小时桶：7d 可以，all 太久时退回按日期选粒度。
	const week = usageBuckets('7d', CHICAGO, now, usageWindow('7d', CHICAGO, now), null, 'hour');
	assert.equal(week.granularity, 'hour');
	assert.equal(week.buckets.length, 151);
	const all = usageWindow('all', 'UTC', now);
	const downgraded = usageBuckets('all', 'UTC', now, all, Date.UTC(2026, 0, 15, 12), 'hour');
	assert.equal(downgraded.granularity, 'month');
});

test('用量窗口：上一周期同一本地钟点落在夏令时跳过的空档时按切换前偏移顺延', () => {
	// 芝加哥 2026-03-15 02:30:15.250 CDT；上一周期同钟点 3 月 8 日 02:30 不存在（夏令时开始跳过），按切换前的 CST 顺延为 03:30 CDT。
	const now = Date.UTC(2026, 2, 15, 7, 30, 15, 250);
	const week = usageWindow('7d', CHICAGO, now);
	assert.equal(week.previousUntil, Date.UTC(2026, 2, 8, 8, 30, 15, 250));
});

test('用量分桶：日桶在夏令时切换当天分别是 23 和 25 小时，最后桶到明天零点', () => {
	const springNow = Date.UTC(2026, 2, 9, 12, 0, 0, 0);
	const springWindow = usageWindow('7d', CHICAGO, springNow);
	const spring = usageBuckets('7d', CHICAGO, springNow, springWindow, null, 'auto');
	assert.equal(spring.granularity, 'day');
	assert.equal(spring.buckets.length, 7);
	const springDay = spring.buckets.find(bucket => bucket.start === Date.UTC(2026, 2, 8, 6, 0, 0, 0));
	assert.ok(springDay);
	assert.equal(springDay.end - springDay.start, 23 * 60 * 60 * 1000);
	assert.ok(spring.buckets.at(-1)!.end > springNow);

	const fallNow = Date.UTC(2026, 10, 2, 12, 0, 0, 0);
	const fallWindow = usageWindow('7d', CHICAGO, fallNow);
	const fall = usageBuckets('7d', CHICAGO, fallNow, fallWindow, null, 'auto');
	const fallDay = fall.buckets.find(bucket => bucket.start === Date.UTC(2026, 10, 1, 5, 0, 0, 0));
	assert.ok(fallDay);
	assert.equal(fallDay.end - fallDay.start, 25 * 60 * 60 * 1000);
});

test('用量分桶：周从周一开始，跨月跨年；空 all 返回空数组和 day', () => {
	const now = Date.UTC(2026, 0, 2, 12, 0, 0, 0);
	const all = usageWindow('all', 'UTC', now);
	const week = usageBuckets('all', 'UTC', now, all, Date.UTC(2025, 11, 22, 12, 0, 0, 0), 'week');
	assert.equal(week.granularity, 'week');
	assert.deepEqual(week.buckets.map(bucket => [bucket.start, bucket.end]), [
		[Date.UTC(2025, 11, 22), Date.UTC(2025, 11, 29)],
		[Date.UTC(2025, 11, 29), Date.UTC(2026, 0, 5)],
	]);
	assert.deepEqual(usageBuckets('all', 'UTC', now, all, null, 'auto'), { granularity: 'day', buckets: [] });
});

test('用量分桶：auto 选日/周/月/年，超过 240 桶自动降级', () => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
	const all = usageWindow('all', 'UTC', now);
	const month = usageBuckets('all', 'UTC', now, all, Date.UTC(2026, 0, 15, 12), 'auto');
	assert.equal(month.granularity, 'month');
	assert.equal(month.buckets.length, 12);
	assert.equal(month.buckets[0]!.start, Date.UTC(2026, 0, 1));
	assert.equal(month.buckets.at(-1)!.end, Date.UTC(2027, 0, 1));

	const year = usageBuckets('all', 'UTC', now, all, Date.UTC(1996, 0, 15, 12), 'auto');
	assert.equal(year.granularity, 'year');
	assert.equal(year.buckets.length, 31);

	const downgraded = usageBuckets('all', 'UTC', now, all, Date.UTC(2025, 0, 1, 12), 'day');
	assert.equal(downgraded.granularity, 'week');

	const toYear = usageBuckets('all', 'UTC', now, all, Date.UTC(1996, 0, 15, 12), 'day');
	assert.equal(toYear.granularity, 'year');
	assert.equal(toYear.buckets.length, 31);
});
