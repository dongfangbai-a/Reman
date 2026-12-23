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
	readonly startedAt: number;
}

function insertRequest(runtime: Runtime, input: IRequestInput): void {
	const kind = input.kind ?? 'response';
	const runId = runtime.db.run(
		`INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES (?, ?, 'completed', ?, ?)`,
		input.memberId, kind, input.startedAt, input.startedAt + 1,
	).lastId;
	runtime.db.run(
		`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, input_tokens, cached_tokens, output_tokens, started_at, ended_at)
		 VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
		runId, kind, input.provider, input.model, input.status,
		input.status === 'completed' ? input.input ?? 0 : null,
		input.status === 'completed' ? input.cached ?? 0 : null,
		input.status === 'completed' ? input.output ?? 0 : null,
		input.startedAt, input.startedAt + 1,
	);
}

function sumSeries(series: readonly IUsageSeriesPoint[]) {
	return series.reduce((sum, point) => ({
		requests: sum.requests + point.requests,
		failedRequests: sum.failedRequests + point.failedRequests,
		inputTokens: sum.inputTokens + point.inputTokens,
		cachedTokens: sum.cachedTokens + point.cachedTokens,
		outputTokens: sum.outputTokens + point.outputTokens,
	}), { requests: 0, failedRequests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 });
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
	assert.deepEqual(overview.totals, { requests: 2, failedRequests: 2, inputTokens: 1500, cachedTokens: 300, outputTokens: 120 });
	assert.deepEqual(overview.previous, { requests: 1, failedRequests: 1, inputTokens: 300, cachedTokens: 0, outputTokens: 30 });
	assert.deepEqual(overview.byKind, [
		{ key: 'response', requests: 1, failedRequests: 1, inputTokens: 1000, cachedTokens: 200, outputTokens: 100 },
		{ key: 'optimization', requests: 1, failedRequests: 1, inputTokens: 500, cachedTokens: 100, outputTokens: 20 },
	]);
	assert.equal(overview.granularity, 'day');
	assert.equal(overview.series.length, 7);
	assert.deepEqual(sumSeries(overview.series), {
		requests: overview.totals.requests, failedRequests: overview.totals.failedRequests,
		inputTokens: overview.totals.inputTokens, cachedTokens: overview.totals.cachedTokens, outputTokens: overview.totals.outputTokens,
	});
	assert.equal(overview.series.at(-1)!.end, Date.UTC(2026, 11, 24, 6, 0, 0, 0));
	assert.ok(overview.series.at(-1)!.end > now);

	const modelMap = new Map(overview.models.map(group => [group.key, group]));
	assert.deepEqual(modelMap.get('p1/m1'), { key: 'p1/m1', provider: 'p1', model: 'm1', requests: 1, inputTokens: 1000, cachedTokens: 200, outputTokens: 100 });
	assert.deepEqual(modelMap.get('p1/m2'), { key: 'p1/m2', provider: 'p1', model: 'm2', requests: 1, inputTokens: 500, cachedTokens: 100, outputTokens: 20 });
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
	});

	// 全部：没有 previous 和四个边界；从最早一条请求所在桶到当前桶，求和与全部合计一致。
	const all = runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO });
	assert.deepEqual([all.since, all.until, all.previousSince, all.previousUntil, all.previous], [null, null, null, null, null]);
	assert.deepEqual(all.totals, { requests: 5, failedRequests: 3, inputTokens: 3687, cachedTokens: 300, outputTokens: 337 });
	assert.equal(all.granularity, 'month');
	assert.deepEqual(sumSeries(all.series), {
		requests: all.totals.requests, failedRequests: all.totals.failedRequests,
		inputTokens: all.totals.inputTokens, cachedTokens: all.totals.cachedTokens, outputTokens: all.totals.outputTokens,
	});
	assert.equal(all.models.some(group => group.key === 'p9/old'), true);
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
	assert.deepEqual(all.totals, { requests: 2, failedRequests: 0, inputTokens: 400, cachedTokens: 40, outputTokens: 40 });
	assert.equal(all.members.length, 1);
});

test('用量看板：空库 all 返回空趋势、day 和两项全零的 byKind', async t => {
	const now = Date.UTC(2026, 11, 23, 12, 0, 0, 0);
	const runtime = testRuntime(t, { now: () => now });
	t.after(async () => runtime.close());
	const overview = runtime.runs.usageOverview({ range: 'all', timeZone: CHICAGO });
	assert.equal(overview.granularity, 'day');
	assert.deepEqual(overview.series, []);
	assert.deepEqual(overview.totals, { requests: 0, failedRequests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 });
	assert.deepEqual(overview.byKind.map(item => item.key), ['response', 'optimization']);
	assert.deepEqual(overview.models, []);
	assert.deepEqual(overview.members, []);
});
