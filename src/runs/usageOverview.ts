import { addCacheTotals, cacheAggregateSql, cacheTotals, type CacheRow } from './cacheUsage.ts';
import { addDays, localTime, toInstant, weekday, type ILocalTime } from '../common/time.ts';
import type { IReadOnlyDatabase } from '../database/database.ts';
import type { IUsageGroup, IUsageTotals, UsageGroupBy } from './runs.ts';

/** 用量看板的时间范围：今天、24 小时、7 天、30 天、全部。 */
export type UsageRange = 'today' | '24h' | '7d' | '30d' | 'all';
/** 趋势图的分桶粒度；hour 用于今天和 24 小时，year 是很长历史时的兜底。 */
export type UsageGranularity = 'hour' | 'day' | 'week' | 'month' | 'year';
export type UsageGranularityInput = UsageGranularity | 'auto';
/** 按本地日历分的粒度，也是小时桶太多时降级到的粒度。 */
type DateGranularity = Exclude<UsageGranularity, 'hour'>;

/** 当前窗口和上一周期；`all` 时全部为 null。 */
export interface IUsageWindow {
	readonly since: number | null;
	readonly until: number | null;
	readonly previousSince: number | null;
	readonly previousUntil: number | null;
}

export interface IUsageBucket {
	readonly start: number;
	readonly end: number;
}

export interface IUsageSummary extends IUsageTotals {
	readonly failedRequests: number;
}

export interface IUsageSeriesPoint extends IUsageSummary {
	readonly start: number;
	readonly end: number;
}

export interface IUsageKindGroup extends IUsageSummary {
	readonly key: 'response' | 'optimization';
}

export interface IUsageOverview {
	readonly range: UsageRange;
	readonly timeZone: string;
	readonly since: number | null;
	readonly until: number | null;
	readonly previousSince: number | null;
	readonly previousUntil: number | null;
	readonly totals: IUsageSummary;
	readonly previous: IUsageSummary | null;
	readonly granularity: UsageGranularity;
	readonly series: readonly IUsageSeriesPoint[];
	readonly byKind: readonly IUsageKindGroup[];
	readonly models: readonly IUsageGroup[];
	readonly members: readonly IUsageGroup[];
}

export const USAGE_MAX_BUCKETS = 240;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const AUTO_DAY_MAX_DAYS = 45;
const AUTO_WEEK_MAX_DAYS = 180;

type CalendarDate = Pick<ILocalTime, 'year' | 'month' | 'day'>;
type MutableUsageSummary = { -readonly [K in keyof IUsageSummary]: IUsageSummary[K] };

function emptyUsageSummary(): MutableUsageSummary {
	return { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0, failedRequests: 0 };
}

function dateOnly(local: ILocalTime): CalendarDate {
	return { year: local.year, month: local.month, day: local.day };
}

function addDateDays(date: CalendarDate, days: number): CalendarDate {
	return dateOnly(addDays({ ...date, hour: 0, minute: 0, second: 0 }, days));
}

function compareDate(left: CalendarDate, right: CalendarDate): number {
	return left.year - right.year || left.month - right.month || left.day - right.day;
}

function startOfLocalDay(date: CalendarDate, timeZone: string): number {
	return toInstant({ ...date, hour: 0, minute: 0, second: 0 }, timeZone);
}

/** 某个时刻在本地所在的小时已经过去多久；夏令时回拨那天出现两次的小时，第二次也按实际经过的时间算。 */
function msIntoLocalHour(instant: number, timeZone: string): number {
	const local = localTime(instant, timeZone);
	const milliseconds = ((instant % 1000) + 1000) % 1000;
	return local.minute * 60_000 + local.second * 1000 + milliseconds;
}

/** 某个时刻在本地所在小时的起点。 */
function startOfLocalHour(instant: number, timeZone: string): number {
	return instant - msIntoLocalHour(instant, timeZone);
}

function localDateOf(instant: number, timeZone: string): CalendarDate {
	return dateOnly(localTime(instant, timeZone));
}

function calendarDayNumber(date: CalendarDate): number {
	return Math.round(Date.UTC(date.year, date.month - 1, date.day) / DAY_MS);
}

function calendarSpanDays(start: CalendarDate, end: CalendarDate): number {
	return calendarDayNumber(end) - calendarDayNumber(start) + 1;
}

/**
 * 当前窗口和上一周期：
 * - today：本地今天 00:00 到 now；上一周期是本地昨天 00:00 到昨天同一本地钟点。
 * - 24h：当前本地小时开始往前 23 小时到 now（整 24 个小时桶）；上一周期是再往前 24 小时。
 * - 7d：当前本地今天-6 日 00:00 到现在；上一周期今天-13 日 00:00 到本地今天-7 日同一钟点。
 * - 30d：当前本地今天-29 日 00:00 到现在；上一周期今天-59 日 00:00 到本地今天-30 日同一钟点。
 * - all：四个边界都是 null。
 */
export function usageWindow(range: UsageRange, timeZone: string, now: number): IUsageWindow {
	if (range === 'all') return { since: null, until: null, previousSince: null, previousUntil: null };
	const local = localTime(now, timeZone);
	const milliseconds = ((now % 1000) + 1000) % 1000;
	if (range === '24h') {
		const since = startOfLocalHour(now, timeZone) - 23 * HOUR_MS;
		return { since, until: now, previousSince: since - DAY_MS, previousUntil: now - DAY_MS };
	}
	if (range === 'today') {
		const previousDate = addDateDays(local, -1);
		const previousUntil = toInstant({ ...previousDate, hour: local.hour, minute: local.minute, second: local.second }, timeZone) + milliseconds;
		return { since: startOfLocalDay(local, timeZone), until: now, previousSince: startOfLocalDay(previousDate, timeZone), previousUntil };
	}
	const days = range === '7d' ? 7 : 30;
	const previousDate = addDateDays(local, -days);
	const previousUntil = toInstant({ ...previousDate, hour: local.hour, minute: local.minute, second: local.second }, timeZone) + milliseconds;
	return {
		since: startOfLocalDay(addDateDays(local, -(days - 1)), timeZone),
		until: now,
		previousSince: startOfLocalDay(addDateDays(local, -(days * 2 - 1)), timeZone),
		previousUntil,
	};
}

function nextGranularity(granularity: DateGranularity): DateGranularity {
	if (granularity === 'day') return 'week';
	if (granularity === 'week') return 'month';
	return 'year';
}

/** 每个桶的起始日期，从 start 所在桶到 end 所在桶。下一个桶的起点就是前一个桶的终点。 */
function bucketDates(start: CalendarDate, end: CalendarDate, granularity: DateGranularity): CalendarDate[] {
	const dates: CalendarDate[] = [];
	if (granularity === 'day') {
		for (let date = start; compareDate(date, end) <= 0; date = addDateDays(date, 1)) dates.push(date);
	} else if (granularity === 'week') {
		for (let date = addDateDays(start, 1 - weekday(start)); compareDate(date, end) <= 0; date = addDateDays(date, 7)) dates.push(date);
	} else if (granularity === 'month') {
		let year = start.year;
		let month = start.month;
		while (year < end.year || (year === end.year && month <= end.month)) {
			dates.push({ year, month, day: 1 });
			if (month === 12) {
				year += 1;
				month = 1;
			} else {
				month += 1;
			}
		}
	} else {
		for (let year = start.year; year <= end.year; year++) dates.push({ year, month: 1, day: 1 });
	}
	return dates;
}

/** 某个桶起始日期之后的下一个桶边界。 */
function nextBucketDate(date: CalendarDate, granularity: DateGranularity): CalendarDate {
	if (granularity === 'day') return addDateDays(date, 1);
	if (granularity === 'week') return addDateDays(date, 7);
	if (granularity === 'month') return { year: date.month === 12 ? date.year + 1 : date.year, month: date.month === 12 ? 1 : date.month + 1, day: 1 };
	return { year: date.year + 1, month: 1, day: 1 };
}

function bucketsFor(start: CalendarDate, end: CalendarDate, granularity: DateGranularity, timeZone: string): IUsageBucket[] {
	const dates = bucketDates(start, end, granularity);
	if (dates.length === 0) return [];
	// 时区换算最费时：相邻两桶共用一条边界，每条边界只算一次。
	const boundaries = dates.map(date => startOfLocalDay(date, timeZone));
	boundaries.push(startOfLocalDay(nextBucketDate(dates.at(-1)!, granularity), timeZone));
	return dates.map((_, index) => ({ start: boundaries[index]!, end: boundaries[index + 1]! }));
}

function bucketCount(start: CalendarDate, end: CalendarDate, granularity: DateGranularity): number {
	if (granularity === 'day') return calendarSpanDays(start, end);
	if (granularity === 'week') {
		const weekStart = addDateDays(start, 1 - weekday(start));
		const days = calendarDayNumber(end) - calendarDayNumber(weekStart);
		return days < 0 ? 0 : Math.floor(days / 7) + 1;
	}
	if (granularity === 'month') return (end.year - start.year) * 12 + end.month - start.month + 1;
	return end.year - start.year + 1;
}

function chooseGranularity(requested: DateGranularity | 'auto', start: CalendarDate, end: CalendarDate): DateGranularity {
	let granularity: DateGranularity;
	if (requested === 'auto') {
		const spanDays = calendarSpanDays(start, end);
		if (spanDays <= AUTO_DAY_MAX_DAYS) granularity = 'day';
		else if (spanDays <= AUTO_WEEK_MAX_DAYS) granularity = 'week';
		else granularity = bucketCount(start, end, 'month') <= USAGE_MAX_BUCKETS ? 'month' : 'year';
	} else {
		granularity = requested;
	}
	while (granularity !== 'year' && bucketCount(start, end, granularity) > USAGE_MAX_BUCKETS) {
		granularity = nextGranularity(granularity);
	}
	return granularity;
}

/** 按本地小时分桶：从 start 起每小时一桶，直到 now 所在的小时（含）。 */
function hourlyBuckets(start: number, now: number): IUsageBucket[] {
	const count = Math.floor((now - start) / HOUR_MS) + 1;
	return Array.from({ length: count }, (_, index) => ({ start: start + index * HOUR_MS, end: start + (index + 1) * HOUR_MS }));
}

/**
 * 当前窗口的连续分桶（含当前未结束的桶）。`earliest` 只在 `all` 时用到：从最早一条已结束的请求所在桶到 `now` 所在桶；
 * 没有已结束的请求时返回空数组和 `day`。`now` 一般是当前时刻，`all` 时也可能是不早于最晚一条请求的时刻。
 * today 和 24h 默认按小时分桶；其他范围显式要小时桶时，超过 240 个就退回按日期选粒度。
 */
export function usageBuckets(
	range: UsageRange,
	timeZone: string,
	now: number,
	window: IUsageWindow,
	earliest: number | null,
	requested: UsageGranularityInput,
): { granularity: UsageGranularity; buckets: IUsageBucket[] } {
	if (range === 'all' && earliest === null) return { granularity: 'day', buckets: [] };
	const start = range === 'all' ? localDateOf(earliest!, timeZone) : localDateOf(window.since!, timeZone);
	const end = localDateOf(now, timeZone);
	const hourly = range === '24h' || range === 'today';
	if (hourly && (requested === 'auto' || requested === 'hour')) {
		return { granularity: 'hour', buckets: hourlyBuckets(window.since!, now) };
	}
	if (requested === 'hour') {
		const hourStart = startOfLocalHour(range === 'all' ? earliest! : window.since!, timeZone);
		if (Math.floor((now - hourStart) / HOUR_MS) + 1 <= USAGE_MAX_BUCKETS) {
			return { granularity: 'hour', buckets: hourlyBuckets(hourStart, now) };
		}
	}
	const granularity = chooseGranularity(requested === 'hour' ? 'auto' : requested, start, end);
	return { granularity, buckets: bucketsFor(start, end, granularity, timeZone) };
}

/** 看板统计的请求类型，和 model_requests.kind 的取值一致。 */
const USAGE_KINDS = ['response', 'optimization'] as const;
type UsageKind = typeof USAGE_KINDS[number];

/** 一类请求在一段时间里的用量和覆盖数；kind 为空字符串时不分类。 */
function usageAggregateSql(kind: UsageKind | ''): string {
	const ofKind = kind === '' ? '' : ` AND kind = '${kind}'`;
	const completed = `status = 'completed'${ofKind}`;
	const tokens = (column: string) => `COALESCE(SUM(${column}_tokens) FILTER (WHERE ${completed}), 0) AS ${kind}${column}Tokens`;
	return [
		`COUNT(*) FILTER (WHERE ${completed}) AS ${kind}requests`,
		`COUNT(*) FILTER (WHERE status IN ('failed', 'stopped')${ofKind}) AS ${kind}failedRequests`,
		tokens('input'),
		tokens('cached'),
		tokens('output'),
		cacheAggregateSql(kind, `FILTER (WHERE ${completed})`),
		...(['input', 'cached', 'output'] as const).map(column => `COUNT(${column}_tokens) FILTER (WHERE ${completed}) AS ${kind}${column}Reports`),
	].join(', ');
}

/**
 * 一段时间 [?, ?) 里两类请求各项合计。趋势的每个桶和上一周期都用这一条：
 * 每次都是 started_at 索引上的一次范围查找，没有分组，也不用临时 B-tree；
 * 当前范围的合计和按类型的拆分由各桶相加得到，不另外再查一遍。
 */
export const USAGE_RANGE_SQL = `SELECT ${USAGE_KINDS.map(usageAggregateSql).join(', ')} FROM model_requests WHERE started_at >= ? AND started_at < ?`;

/**
 * 全部历史里最早和最晚一条已结束的请求（进行中的不算）：决定 `all` 的统计边界。
 * 用 ORDER BY 走 started_at 索引，取到第一条就停；带状态条件的 MIN/MAX 用不上索引，会扫整张表。
 */
export const USAGE_EARLIEST_SQL = "SELECT started_at FROM model_requests WHERE status IN ('completed', 'failed', 'stopped') ORDER BY started_at LIMIT 1";
export const USAGE_LATEST_SQL = "SELECT started_at FROM model_requests WHERE status IN ('completed', 'failed', 'stopped') ORDER BY started_at DESC LIMIT 1";

type UsageRangeRow = CacheRow<UsageKind> & Record<`${UsageKind}requests` | `${UsageKind}failedRequests` | `${UsageKind}inputTokens` | `${UsageKind}cachedTokens` | `${UsageKind}outputTokens` | `${UsageKind}${'input' | 'cached' | 'output'}Reports`, number>;

function readRange(reader: IReadOnlyDatabase, since: number, until: number): UsageRangeRow {
	const row = reader.get<UsageRangeRow>(USAGE_RANGE_SQL, since, until);
	if (!row) throw new Error('用量范围统计没有返回结果');
	return row;
}

function addRow(target: MutableUsageSummary, row: UsageRangeRow, kind: UsageKind): void {
	target.requests += row[`${kind}requests`];
	addCacheTotals(target, cacheTotals(row, kind));
	// 列名和 usageAggregateSql 里拼出来的一致。
	target.failedRequests += row[`${kind}failedRequests`];
	target.inputTokens += row[`${kind}inputTokens`];
	target.cachedTokens += row[`${kind}cachedTokens`];
	target.outputTokens += row[`${kind}outputTokens`];
	for (const field of ['inputReports', 'cachedReports', 'outputReports'] as const) target[field] += row[`${kind}${field}`];
}

function usageConditions(memberId?: string, since?: number, until?: number): { range: string; params: (string | number)[] } {
	const conditions: string[] = [];
	const params: (string | number)[] = [];
	if (memberId !== undefined) {
		conditions.push('run.member_id = ?');
		params.push(memberId);
	}
	if (since !== undefined) {
		conditions.push('request.started_at >= ?');
		params.push(since);
	}
	if (until !== undefined) {
		conditions.push('request.started_at < ?');
		params.push(until);
	}
	return { range: conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : '', params };
}

// 已由分组查询限定 completed。三个聚合必须使用同一批样本，不能把缺少计时的输出计入分子。
const TIMED_OUTPUT = 'FILTER (WHERE request.output_duration_ms > 0 AND request.output_tokens > 0)';
const MODEL_SPEED_SQL = `, SUM(request.output_tokens) ${TIMED_OUTPUT} AS timedTokens,
	SUM(request.output_duration_ms) ${TIMED_OUTPUT} AS timedMs, COUNT(*) ${TIMED_OUTPUT} AS timedRequests`;

/** 只算成功的请求。仅看板的模型排行在原查询中附带输出速度，成员和通用用量查询不读计时列。 */
export function usageGroups(reader: IReadOnlyDatabase, groupBy: UsageGroupBy | 'modelWithSpeed', memberId?: string, since?: number, until?: number): IUsageGroup[] {
	const { range, params } = usageConditions(memberId, since, until);
	const groupColumns = groupBy === 'member'
		? 'run.member_id AS member_id'
		: 'request.provider AS provider, request.model AS model';
	const from = groupBy === 'member' || memberId !== undefined
		? 'model_requests request JOIN runs run ON run.run_id = request.run_id'
		: 'model_requests request';
	const rows = reader.all<CacheRow & {
		member_id: string | null; provider: string | null; model: string | null;
		timedTokens?: number | null; timedMs?: number | null; timedRequests?: number;
		requests: number; input_tokens: number; cached_tokens: number; output_tokens: number;
		inputReports: number; cachedReports: number; outputReports: number;
	}>(`
		SELECT ${groupColumns}, COUNT(*) AS requests, ${cacheAggregateSql()},
			COALESCE(SUM(request.input_tokens), 0) AS input_tokens,
			COALESCE(SUM(request.cached_tokens), 0) AS cached_tokens,
			COALESCE(SUM(request.output_tokens), 0) AS output_tokens,
			COUNT(request.input_tokens) AS inputReports, COUNT(request.cached_tokens) AS cachedReports, COUNT(request.output_tokens) AS outputReports${groupBy === 'modelWithSpeed' ? MODEL_SPEED_SQL : ''}
		FROM ${from}
		WHERE request.status = 'completed'${range}
		GROUP BY ${groupBy === 'member' ? 'run.member_id' : 'request.provider, request.model'}
		ORDER BY input_tokens DESC, ${groupBy === 'member' ? 'run.member_id' : 'request.provider, request.model'}
	`, ...params);
	return rows.map(row => ({
		...cacheTotals(row, ''),
		...(row.timedRequests && row.timedTokens && row.timedMs && { outputSpeed: { outputTokens: row.timedTokens, durationMs: row.timedMs, requests: row.timedRequests } }),
		requests: row.requests, inputTokens: row.input_tokens, cachedTokens: row.cached_tokens, outputTokens: row.output_tokens,
		inputReports: row.inputReports, cachedReports: row.cachedReports, outputReports: row.outputReports,
		...groupBy === 'member'
			? { key: row.member_id ?? '', memberId: row.member_id ?? undefined }
			: { key: `${row.provider ?? ''}/${row.model ?? ''}`, provider: row.provider ?? undefined, model: row.model ?? undefined },
	}));
}

/** 只数失败和被停下的：还在跑的请求不是失败，它们成功后进合计。 */
export function usageFailedCount(reader: IReadOnlyDatabase, memberId?: string, since?: number, until?: number): number {
	const { range, params } = usageConditions(memberId, since, until);
	return reader.get<{ failed: number }>(`
		SELECT COUNT(*) AS failed FROM model_requests request${memberId !== undefined ? ' JOIN runs run ON run.run_id = request.run_id' : ''}
		WHERE request.status IN ('failed', 'stopped')${range}`, ...params)?.failed ?? 0;
}

/**
 * 用量看板：当前/上一周期合计、按请求类型拆分、模型/成员排行和连续分桶趋势。
 * 在同一个读取快照里完成；每个桶一次范围聚合，合计和类型拆分由桶相加得到。
 */
export function readUsageOverview(
	reader: IReadOnlyDatabase,
	query: { range: UsageRange; timeZone: string; granularity?: UsageGranularityInput },
	now: number,
): IUsageOverview {
	const window = usageWindow(query.range, query.timeZone, now);
	const all = query.range === 'all';
	// 进行中的请求不计入任何聚合，边界里带上它们只会多出没有数据的桶。
	const earliest = all ? reader.get<{ started_at: number }>(USAGE_EARLIEST_SQL)?.started_at ?? null : null;
	const latest = all ? reader.get<{ started_at: number }>(USAGE_LATEST_SQL)?.started_at ?? null : null;
	// 系统时间往回拨过、请求都晚于「现在」时，趋势要画到最晚那条请求，否则趋势比合计少。
	const last = all && latest !== null ? Math.max(now, latest) : now;
	const { granularity, buckets } = usageBuckets(query.range, query.timeZone, last, window, earliest, query.granularity ?? 'auto');

	const totals = emptyUsageSummary();
	const byKind: Record<UsageKind, IUsageKindGroup> = {
		response: { key: 'response', ...emptyUsageSummary() },
		optimization: { key: 'optimization', ...emptyUsageSummary() },
	};
	const series: IUsageSeriesPoint[] = buckets.map((bucket, index) => {
		// 非 all 时首尾桶只统计窗口内的请求；all 的最后一个桶没有上界：系统时间往回拨过时，晚于当前时刻的请求也在这个桶里。
		const since = all ? bucket.start : Math.max(bucket.start, window.since!);
		const until = all
			? index === buckets.length - 1 ? Number.MAX_SAFE_INTEGER : bucket.end
			: Math.min(bucket.end, window.until!);
		const row = readRange(reader, since, until);
		const point = { ...bucket, ...emptyUsageSummary() };
		for (const kind of USAGE_KINDS) {
			addRow(point, row, kind);
			addRow(totals, row, kind);
			addRow(byKind[kind], row, kind);
		}
		return point;
	});

	let previous: MutableUsageSummary | null = null;
	if (!all) {
		previous = emptyUsageSummary();
		const row = readRange(reader, window.previousSince!, window.previousUntil!);
		for (const kind of USAGE_KINDS) addRow(previous, row, kind);
	}

	const since = all ? undefined : window.since!;
	const until = all ? undefined : window.until!;
	return {
		range: query.range, timeZone: query.timeZone,
		since: window.since, until: window.until, previousSince: window.previousSince, previousUntil: window.previousUntil,
		totals, previous, granularity, series,
		byKind: USAGE_KINDS.map(kind => byKind[kind]),
		models: usageGroups(reader, 'modelWithSpeed', undefined, since, until),
		members: usageGroups(reader, 'member', undefined, since, until),
	};
}
