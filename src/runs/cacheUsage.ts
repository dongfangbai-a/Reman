import type { IModelUsage } from '../models/client.ts';
import { reportedTokens } from '../models/promptCache.ts';

/** 没有报告的字段在请求表中为 NULL。新旧库的用量及失败诊断走同一组参数。 */
export const USAGE_UPDATE = `input_tokens = ?, cached_tokens = ?, output_tokens = ?, reasoning_tokens = ?,
	cache_write_tokens = ?, cache_write_30m_tokens = ?, cache_write_12h_tokens = ?`;

export function usageValues(usage?: IModelUsage): (number | null)[] {
	return [usage?.inputTokens, usage?.cachedTokens, usage?.outputTokens, usage?.reasoningTokens, usage?.cacheWriteTokens,
		usage?.cacheWrite30mTokens, usage?.cacheWrite12hTokens].map(value => reportedTokens(value) ?? null);
}

// 同一条请求必须同时有三项报告，且读写合计不能超过输入。NULL 在 SUM 和 COUNT 中不参与统计。
const columns = {
	cacheWrite: 'cache_write_tokens', cacheWrite30m: 'cache_write_30m_tokens', cacheWrite12h: 'cache_write_12h_tokens',
	plainInput: 'CASE WHEN input_tokens >= cached_tokens + cache_write_tokens THEN input_tokens - cached_tokens - cache_write_tokens END',
};
const fields = Object.keys(columns) as (keyof typeof columns)[];
type CacheMetric = `${keyof typeof columns}${'Tokens' | 'Reports'}`;
export type CacheTotals = Partial<Record<CacheMetric, number>>;
export type CacheRow<P extends string = ''> = Record<`${P}${CacheMetric}`, number | null>;

/** 合计与覆盖数在同一条聚合里产生，不扫描诊断 JSON。 */
export function cacheAggregateSql(prefix = '', filter = ''): string {
	return fields.map(key => `SUM(${columns[key]}) ${filter} AS ${prefix}${key}Tokens,
		COUNT(${columns[key]}) ${filter} AS ${prefix}${key}Reports`).join(', ');
}

/** 全缺时不扩充旧 API 的返回体，明确报告的零仍保留。 */
export function addCacheTotals(target: CacheTotals, row: CacheTotals): void {
	for (const key of fields) {
		const reports = `${key}Reports` as const;
		const tokens = `${key}Tokens` as const;
		if (!row[reports]) continue;
		target[reports] = (target[reports] ?? 0) + row[reports];
		target[tokens] = (target[tokens] ?? 0) + (row[tokens] ?? 0);
	}
}

export function cacheTotals<P extends string>(row: CacheRow<P>, prefix: P): CacheTotals {
	const result: CacheTotals = {};
	for (const key of fields) {
		const reported = row[`${prefix}${key}Reports` as const];
		if (reported) {
			result[`${key}Reports`] = reported;
			result[`${key}Tokens`] = row[`${prefix}${key}Tokens` as const] ?? 0;
		}
	}
	return result;
}
