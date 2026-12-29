import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addAi, testRuntime } from '../testing.ts';
import type { Runtime } from '../runtime.ts';
import type { IUsageSeriesPoint } from './runs.ts';
import { USAGE_EARLIEST_SQL, USAGE_LATEST_SQL, USAGE_RANGE_SQL } from './usageOverview.ts';

const CHICAGO = 'America/Chicago';

interface IRequestInput {
	readonly memberId: string;
	readonly kind?: 'response' | 'optimization';
	readonly provider: string;
	readonly model: string;
	readonly status: 'completed' | 'failed' | 'stopped' | 'running';
	readonly input?: number;
	readonly cached?: number;
	readonly output?: number;
	readonly duration?: number;
	readonly startedAt: number;
}

function insertRequest(runtime: Runtime, input: IRequestInput): void {
	const kind = input.kind ?? 'response';
	const runId = runtime.db.run(
		`INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, ?, 'completed', ?, ?)`,
		input.memberId, kind, input.startedAt, input.startedAt + 1,
	).lastId;
	runtime.db.run(
		`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, input_tokens, cached_tokens, output_tokens, output_duration_ms, started_at, ended_at)
		 VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
		runId, kind, input.provider, input.model, input.status,
		input.status === 'completed' ? input.input ?? 0 : null,
		input.status === 'completed' ? input.cached ?? 0 : null,
		input.status === 'completed' ? input.output ?? 0 : null,
		input.duration ?? null, input.startedAt, input.startedAt + 1,
	);
}

function sumSeries(series: readonly IUsageSeriesPoint[]) {
	return series.reduce((sum, point) => ({
		requests: sum.requests + point.requests,
		failedRequests: sum.failedRequests + point.failedRequests,
		inputTokens: sum.inputTokens + point.inputTokens,
		cachedTokens: sum.cachedTokens + point.cachedTokens,
		outputTokens: sum.outputTokens + point.outputTokens,
		inputReports: sum.inputReports + point.inputReports, cachedReports: sum.cachedReports + point.cachedReports, outputReports: sum.outputReports + point.outputReports,
	}), { requests: 0, failedRequests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0 });
}

test('用量看板：状态口径、当前/上一周期、按类型/模型/成员和分桶求和一致', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0); // 芝加哥 2026-12-23 06:00 CST
	const runtime = testRuntime(t, { now: () => now });
	t.after(async () => runtime.close());
	const human = runtime.members.createHuman('张三');
	const aiA = addAi(runtime, '沈安');
	const aiB = addAi(runtime, '陈屿');
	void human;

	// 当前 7d 窗口：12-17 00:00 Chicago（06:00Z）到 now；上一周期 12-10 00:00 到 12-16 06:00 Chicago。
	const current = now - 60 * 60 * 1000;
	const previousStart = Date.UTC(2026, 11, 10, 6, 0, 0, 0);
	const previousEnd = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
	const since = Date.UTC(2026, 11, 17, 6, 0, 0, 0);
	insertRequest(runtime, { memberId: aiA.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 1000, cached: 200, output: 100, startedAt: current });
	insertRequest(runtime, { memberId: aiB.memberId, kind: 'optimization', provider: 'p1', model: 'm2', status: 'completed', input: 500, cached: 100, output: 20, startedAt: now - 2 * 60 * 60 * 1000 });
	insertRequest(runtime, { memberId: aiA.memberId, provider: 'p1', model: 'm1', status: 'failed', startedAt: now - 3 * 60 * 60 * 1000 });
	insertRequest(runtime, { memberId: aiB.memberId, kind: 'optimization', provider: 'p2', model: 'm3', status: 'stopped', startedAt: now - 4 * 60 * 60 * 1000 });
	// 运行中的请求不算进合计、失败数、分组或趋势。
	insertRequest(runtime, { memberId: aiA.memberId, provider: 'p1', model: 'm1', status: 'running', startedAt: now - 30 * 60 * 1000 });
	// 上一周期：一条完成、一条失败。
	insertRequest(runtime, { memberId: aiA.memberId, provider: 'p2', model: 'm3', status: 'completed', input: 300, cached: 0, output: 30, startedAt: previousStart + 60 * 60 * 1000 });
	insertRequest(runtime, { memberId: aiB.memberId, provider: 'p1', model: 'm1', status: 'failed', startedAt: previousEnd - 60 * 60 * 1000 });
	// 上一周期结束到当前窗口开始之间的空档、以及更早的请求，两边都不算。
	insertRequest(runtime, { memberId: aiA.memberId, provider: 'p9', model: 'gap', status: 'completed', input: 999, cached: 0, output: 99, startedAt: previousEnd + 60 * 60 * 1000 });
	insertRequest(runtime, { memberId: aiA.memberId, provider: 'p9', model: 'old', status: 'completed', input: 888, cached: 0, output: 88, startedAt: Date.UTC(2026, 0, 15, 12, 0, 0, 0) });

	const overview = runtime.runs.usageOverview({ range: '7d', timeZone: CHICAGO });
	assert.equal(overview.range, '7d');
	assert.equal(overview.timeZone, CHICAGO);
	assert.deepEqual([overview.since, overview.until, overview.previousSince, overview.previousUntil], [since, now, previousStart, previousEnd]);
	assert.deepEqual(overview.totals, { requests: 2, failedRequests: 2, inputTokens: 1500, cachedTokens: 300, outputTokens: 120, inputReports: 2, cachedReports: 2, outputReports: 2 });
	assert.deepEqual(overview.previous, { requests: 1, failedRequests: 1, inputTokens: 300, cachedTokens: 0, outputTokens: 30, inputReports: 1, cachedReports: 1, outputReports: 1 });
	assert.deepEqual(overview.byKind, [
		{ key: 'response', requests: 1, failedRequests: 1, inputTokens: 1000, cachedTokens: 200, outputTokens: 100, inputReports: 1, cachedReports: 1, outputReports: 1 },
		{ key: 'optimization', requests: 1, failedRequests: 1, inputTokens: 500, cachedTokens: 100, outputTokens: 20, inputReports: 1, cachedReports: 1, outputReports: 1 },
	]);
	assert.equal(overview.granularity, 'day');
	assert.equal(overview.series.length, 7);
	assert.deepEqual(sumSeries(overview.series), {
		requests: overview.totals.requests, failedRequests: overview.totals.failedRequests,
		inputTokens: overview.totals.inputTokens, cachedTokens: overview.totals.cachedTokens, outputTokens: overview.totals.outputTokens,
		inputReports: overview.totals.inputReports, cachedReports: overview.totals.cachedReports, outputReports: overview.totals.outputReports,
	});
	assert.equal(overview.series.at(-1)!.end, Date.UTC(2026, 11, 24, 6, 0, 0, 0));
	assert.ok(overview.series.at(-1)!.end > now);

	const modelMap = new Map(overview.models.map(group => [group.key, group]));
	assert.deepEqual(modelMap.get('p1/m1'), { key: 'p1/m1', provider: 'p1', model: 'm1', requests: 1, inputTokens: 1000, cachedTokens: 200, outputTokens: 100, inputReports: 1, cachedReports: 1, outputReports: 1 });
	assert.deepEqual(modelMap.get('p1/m2'), { key: 'p1/m2', provider: 'p1', model: 'm2', requests: 1, inputTokens: 500, cachedTokens: 100, outputTokens: 20, inputReports: 1, cachedReports: 1, outputReports: 1 });
	assert.equal(modelMap.has('p9/gap'), false);
	assert.equal(modelMap.has('p9/old'), false);
	assert.equal(modelMap.has('p2/m3'), false);

	const memberMap = new Map(overview.members.map(group => [group.memberId, group]));
	assert.equal(memberMap.get(aiA.memberId)?.requests, 1);
	assert.equal(memberMap.get(aiA.memberId)?.inputTokens, 1000);
	assert.equal(memberMap.get(aiB.memberId)?.requests, 1);
	assert.equal(memberMap.get(aiB.memberId)?.inputTokens, 500);

	// 显式按周：第一个桶从周一（12-14）开始，早于 since 的部分不能多算，求和仍等于 totals。
	const weekly = runtime.runs.usageOverview({ range: '7d', timeZone: CHICAGO, granularity: 'week' });
	assert.equal(weekly.granularity, 'week');
	assert.equal(weekly.series.length, 2);
	assert.equal(weekly.series[0]!.start, Date.UTC(2026, 11, 14, 6, 0, 0, 0));
	assert.deepEqual(sumSeries(weekly.series), {
		requests: overview.totals.requests, failedRequests: overview.totals.failedRequests,
		inputTokens: overview.totals.inputTokens, cachedTokens: overview.totals.cachedTokens, outputTokens: overview.totals.outputTokens,
		inputReports: overview.totals.inputReports, cachedReports: overview.totals.cachedReports, outputReports: overview.totals.outputReports,
	});

	// 全部：没有 previous 和四个边界；从最早一条请求所在桶到当前桶，求和与全部合计一致。
	const all = runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO });
	assert.deepEqual([all.since, all.until, all.previousSince, all.previousUntil, all.previous], [null, null, null, null, null]);
	assert.deepEqual(all.totals, { requests: 5, failedRequests: 3, inputTokens: 3687, cachedTokens: 300, outputTokens: 337, inputReports: 5, cachedReports: 5, outputReports: 5 });
	assert.equal(all.granularity, 'month');
	assert.deepEqual(sumSeries(all.series), {
		requests: all.totals.requests, failedRequests: all.totals.failedRequests,
		inputTokens: all.totals.inputTokens, cachedTokens: all.totals.cachedTokens, outputTokens: all.totals.outputTokens,
		inputReports: all.totals.inputReports, cachedReports: all.totals.cachedReports, outputReports: all.totals.outputReports,
	});
	assert.equal(all.models.some(group => group.key === 'p9/old'), true);
});

test('用量看板：24 小时和今天按小时分桶，上一周期是前一窗口，合计与趋势一致', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 30, 0, 0); // 芝加哥 12-23 06:30 CST
	const runtime = testRuntime(t, { now: () => now });
	t.after(async () => runtime.close());
	const ai = addAi(runtime, '沈安');

	// 24h 当前窗口：12-22 07:00 CST（13:00Z）到 now；上一周期：12-21 07:00 CST（13:00Z）到 12-22 06:30 CST（12:30Z）。
	// today 当前窗口：12-23 00:00 CST（06:00Z）到 now；上一周期：12-22 00:00 CST 到 06:30 CST。
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 100, cached: 20, output: 10, startedAt: now - 30 * 60 * 1000 });
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 200, cached: 50, output: 20, startedAt: Date.UTC(2026, 11, 22, 13, 30, 0, 0) });
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'failed', startedAt: Date.UTC(2026, 11, 22, 13, 10, 0, 0) });
	// 24h 窗口之前一条（不算进 24h），上一周期里两条：E 只在 24h 上一周期，F 两个范围的上一周期都在。
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 999, cached: 0, output: 99, startedAt: Date.UTC(2026, 11, 22, 12, 59, 0, 0) });
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 50, cached: 0, output: 5, startedAt: Date.UTC(2026, 11, 21, 13, 30, 0, 0) });
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 40, cached: 10, output: 4, startedAt: Date.UTC(2026, 11, 22, 7, 0, 0, 0) });

	const day = runtime.runs.usageOverview({ range: '24h', timeZone: CHICAGO });
	assert.equal(day.granularity, 'hour');
	assert.equal(day.series.length, 24);
	assert.deepEqual([day.since, day.until, day.previousSince, day.previousUntil], [
		Date.UTC(2026, 11, 22, 13, 0, 0, 0), now, Date.UTC(2026, 11, 21, 13, 0, 0, 0), Date.UTC(2026, 11, 22, 12, 30, 0, 0),
	]);
	assert.deepEqual(day.totals, { requests: 2, failedRequests: 1, inputTokens: 300, cachedTokens: 70, outputTokens: 30, inputReports: 2, cachedReports: 2, outputReports: 2 });
	assert.deepEqual(day.previous, { requests: 2, failedRequests: 0, inputTokens: 90, cachedTokens: 10, outputTokens: 9, inputReports: 2, cachedReports: 2, outputReports: 2 });
	assert.equal(day.series[0]!.start, Date.UTC(2026, 11, 22, 13, 0, 0, 0));
	assert.deepEqual(day.series[0], {
		start: Date.UTC(2026, 11, 22, 13, 0, 0, 0), end: Date.UTC(2026, 11, 22, 14, 0, 0, 0),
		requests: 1, failedRequests: 1, inputTokens: 200, cachedTokens: 50, outputTokens: 20, inputReports: 1, cachedReports: 1, outputReports: 1,
	});
	assert.equal(day.series.at(-1)!.start, Date.UTC(2026, 11, 23, 12, 0, 0, 0));
	assert.equal(day.series.at(-1)!.end, Date.UTC(2026, 11, 23, 13, 0, 0, 0));
	assert.equal(day.series.at(-1)!.requests, 1);
	assert.deepEqual(sumSeries(day.series), day.totals);

	const today = runtime.runs.usageOverview({ range: 'today', timeZone: CHICAGO });
	assert.equal(today.granularity, 'hour');
	assert.equal(today.series.length, 7); // 00:00 到 06:00
	assert.deepEqual([today.since, today.previousSince, today.previousUntil], [
		Date.UTC(2026, 11, 23, 6, 0, 0, 0), Date.UTC(2026, 11, 22, 6, 0, 0, 0), Date.UTC(2026, 11, 22, 12, 30, 0, 0),
	]);
	assert.deepEqual(today.totals, { requests: 1, failedRequests: 0, inputTokens: 100, cachedTokens: 20, outputTokens: 10, inputReports: 1, cachedReports: 1, outputReports: 1 });
	assert.deepEqual(today.previous, { requests: 1, failedRequests: 0, inputTokens: 40, cachedTokens: 10, outputTokens: 4, inputReports: 1, cachedReports: 1, outputReports: 1 });
	assert.equal(today.series[0]!.start, Date.UTC(2026, 11, 23, 6, 0, 0, 0));
	assert.equal(today.series.at(-1)!.start, Date.UTC(2026, 11, 23, 12, 0, 0, 0));
	assert.deepEqual(sumSeries(today.series), today.totals);
	assert.deepEqual(today.models.map(group => group.key), ['p1/m1']);
});

test('用量看板：每个桶的范围聚合和全部历史的边界查询都走索引，不用临时 B-tree', async t => {
	const runtime = testRuntime(t);
	t.after(async () => runtime.close());
	const plan = (sql: string, ...params: (string | number)[]) => runtime.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
		.map(row => row.detail).join('\n');
	const range = plan(USAGE_RANGE_SQL, 1, 2);
	assert.match(range, /SEARCH model_requests USING INDEX model_requests_started_idx \(started_at>\? AND started_at<\?\)/);
	assert.doesNotMatch(range, /TEMP B-TREE/);
	// 按 started_at 的顺序扫索引、取到第一条就停（计划里是 SCAN … USING INDEX，不是按主键查）。
	for (const sql of [USAGE_EARLIEST_SQL, USAGE_LATEST_SQL]) {
		const extent = plan(sql);
		assert.match(extent, /USING INDEX model_requests_started_idx/);
		assert.doesNotMatch(extent, /TEMP B-TREE/);
	}
});

test('用量看板：进行中的请求不决定「全部」的统计边界，不产生空桶', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
	const runtime = testRuntime(t, { now: () => now });
	t.after(async () => runtime.close());
	const ai = addAi(runtime, '沈安');
	// 只有一条一年前的进行中请求：没有已结束的请求，趋势是空的。
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'running', startedAt: Date.UTC(2025, 11, 23, 12, 0, 0, 0) });
	assert.deepEqual(runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO }).series, []);
	// 加一条今天的完成请求：趋势只从今天这个桶开始，不从一年前开始。
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 10, cached: 0, output: 1, startedAt: now - 60 * 60 * 1000 });
	const all = runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO });
	assert.equal(all.granularity, 'day');
	assert.equal(all.series.length, 1);
	assert.deepEqual(sumSeries(all.series), all.totals);
});

test('用量看板：系统时间往回拨过、请求都晚于当前时刻时，全部范围的合计和趋势仍然一致', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
	const runtime = testRuntime(t, { now: () => now });
	t.after(async () => runtime.close());
	const ai = addAi(runtime, '沈安');
	// 两条请求都在「现在」之后：一条今天，一条明天。
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 100, cached: 40, output: 10, startedAt: now + 60 * 60 * 1000 });
	insertRequest(runtime, { memberId: ai.memberId, provider: 'p1', model: 'm1', status: 'completed', input: 300, cached: 0, output: 30, startedAt: now + 30 * 60 * 60 * 1000 });

	const all = runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO });
	assert.equal(all.granularity, 'day');
	assert.equal(all.series.length, 2);
	assert.deepEqual(sumSeries(all.series), all.totals);
	assert.deepEqual(all.totals, { requests: 2, failedRequests: 0, inputTokens: 400, cachedTokens: 40, outputTokens: 40, inputReports: 2, cachedReports: 2, outputReports: 2 });
	assert.equal(all.members.length, 1);
});

test('用量看板：空库 all 返回空趋势、day 和两项全零的 byKind', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
	const runtime = testRuntime(t, { now: () => now });
	t.after(async () => runtime.close());
	const overview = runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO });
	assert.equal(overview.granularity, 'day');
	assert.deepEqual(overview.series, []);
	assert.deepEqual(overview.totals, { requests: 0, failedRequests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0 });
	assert.deepEqual(overview.byKind.map(item => item.key), ['response', 'optimization']);
	assert.deepEqual(overview.models, []);
	assert.deepEqual(overview.members, []);
});

test('模型速度复用原排行查询，不增加分桶或分组查询，不改变时间索引和排序计划', t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const groups = t.mock.method(runtime.db, 'all');
	const ranges = t.mock.method(runtime.db, 'get');
	const overview = runtime.runs.usageOverview({ range: '24h', timeZone: 'UTC' });
	const queries = groups.mock.calls.map(call => call.arguments[0]);
	assert.equal(queries.length, 2);
	assert.equal(ranges.mock.callCount(), overview.series.length + 1); // 另一次为上一周期
	assert.ok(ranges.mock.calls.every(call => call.arguments[0] === USAGE_RANGE_SQL));
	const model = queries.find(sql => sql.includes('output_duration_ms'))!;
	assert.match(model, /GROUP BY request.provider, request.model/);
	assert.equal(queries.filter(sql => sql.includes('output_duration_ms')).length, 1);
	runtime.runs.usage({ since: overview.since!, until: overview.until! });
	const ordinary = groups.mock.calls[2]!.arguments[0];
	assert.doesNotMatch(ordinary, /output_duration_ms/);
	const plan = (sql: string) => runtime.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, overview.since, overview.until).map(row => row.detail);
	assert.deepEqual(plan(model), plan(ordinary));
});

test('输出速度只随看板的模型排行返回，按供应商和模型汇总同一批有效成功请求', t => {
	const now = Date.UTC(2026, 11, 23, 12);
	const runtime = testRuntime(t, { now: () => now });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	const base = { memberId, provider: 'a', model: 'm', startedAt: now - 1000, status: 'completed', output: 100, duration: 500 } as const;
	insertRequest(runtime, base);
	insertRequest(runtime, { ...base, memberId: addAi(runtime, '陈屿').memberId, kind: 'optimization', output: 10000, duration: 100000 });
	insertRequest(runtime, { ...base, output: 0 });
	insertRequest(runtime, { ...base, duration: 0 });
	insertRequest(runtime, { ...base, duration: undefined });
	insertRequest(runtime, { ...base, provider: 'b', duration: 2000 });
	insertRequest(runtime, { ...base, model: 'old', duration: undefined });
	insertRequest(runtime, { ...base, startedAt: now - 86400000 });
	insertRequest(runtime, { ...base, startedAt: now });
	for (const status of ['failed', 'running', 'stopped'] as const) insertRequest(runtime, { ...base, status });
	// 即使异常记录带了输出和耗时，也不应纳入样本。
	runtime.db.run("UPDATE model_requests SET output_tokens = 999 WHERE status <> 'completed'");

	const overview = runtime.runs.usageOverview({ range: '24h', timeZone: 'UTC' });
	const groups = new Map(overview.models.map(group => [group.key, group]));
	const model = groups.get('a/m')!;
	assert.equal(model.requests, 5);
	assert.equal(model.outputTokens, 10300);
	assert.deepEqual(model.outputSpeed, { outputTokens: 10100, durationMs: 100500, requests: 2 });
	assert.deepEqual(groups.get('b/m')?.outputSpeed, { outputTokens: 100, durationMs: 2000, requests: 1 });
	assert.equal(runtime.runs.usageOverview({ range: 'all', timeZone: 'UTC' }).models.find(m => m.key === 'a/m')?.outputSpeed?.requests, 4);
	for (const row of [groups.get('a/old')!, overview.totals, overview.previous!, ...overview.members, ...overview.byKind, ...overview.series,
		...runtime.runs.usage().groups, ...runtime.runs.usage({ memberId }).groups]) {
		assert.ok(!('outputSpeed' in row));
	}
});

test('缓存写入按成功请求和字段独立统计，旧数据不参与普通输入差值，分组与趋势结果一致', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
	const runtime = testRuntime(t, { now: () => now });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '沈安');
	for (const [i, status] of (['completed', 'completed', 'completed', 'failed', 'stopped', 'running'] as const).entries()) {
		insertRequest(runtime, { memberId, provider: 'p1', model: 'm1', status, input: 100, cached: 40, output: 10, startedAt: now - 5000 + i });
		if (!i) continue;
		runtime.db.run(`UPDATE model_requests SET cache_write_tokens = ?, cache_write_30m_tokens = ?, cache_write_12h_tokens = ? WHERE started_at = ?`,
			i === 1 ? 50 : i === 2 ? 0 : 90, i === 1 ? 40 : null, i === 1 ? 10 : 0, now - 5000 + i);
	}
	const usage = runtime.runs.usage({ memberId });
	const overview = runtime.runs.usageOverview({ range: '24h', timeZone: 'UTC' });
	for (const row of [usage, usage.groups[0]!, overview.totals, overview.byKind[0]!, overview.models[0]!, overview.members[0]!, overview.series.find(point => point.requests)!]) {
		assert.deepEqual([row.requests, row.inputTokens, row.cachedTokens, row.outputTokens], [3, 300, 120, 30]);
		assert.deepEqual([row.cacheWriteTokens, row.cacheWriteReports, row.plainInputTokens, row.plainInputReports], [50, 2, 70, 2]);
		assert.deepEqual([row.cacheWrite30mTokens, row.cacheWrite30mReports, row.cacheWrite12hTokens, row.cacheWrite12hReports], [40, 1, 10, 2]);
	}
	assert.equal(overview.previous?.cacheWriteReports, undefined);
	assert.equal(overview.byKind[1]?.cacheWriteReports, undefined);
	const runs = runtime.runs.list(memberId).reverse();
	assert.deepEqual(runs.map(r => r.plainInputTokens), [undefined, 10, 60, undefined, undefined, undefined]);
	assert.deepEqual(runs.map(r => r.cacheWriteTokens), [undefined, 50, 0, undefined, undefined, undefined]);
});
