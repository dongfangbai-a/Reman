import { CACHE_MISS_REASONS, type ICacheDiagnostic, type ICacheUsage } from '../../../src/models/promptCache.ts';
import type { CacheTotals } from '../../../src/runs/cacheUsage.ts';

const fields = [
	['cached', '缓存读取'], ['cacheWrite', '缓存写入'], ['cacheWrite30m', '30 分钟写入'],
	['cacheWrite12h', '12 小时写入'], ['plainInput', '普通输入'],
] as const;

type CacheValues = ICacheUsage & CacheTotals & { cachedTokens?: number | null; cachedReports?: number };

/** 每个字段独立判断覆盖率。单次请求不需要报告数，合计只标注覆盖不全的项目。 */
export function cacheFacts(values: CacheValues, requests?: number): [string, string][] {
	if (values.cacheWriteTokens == null && values.cacheWrite30mTokens == null && values.cacheWrite12hTokens == null) return [];
	return fields.flatMap(([key, label]): [string, string][] => {
		const tokens = values[`${key}Tokens`];
		if (tokens == null) return [];
		const count = values[`${key}Reports`];
		if (requests !== undefined && !count) return [];
		const partial = requests !== undefined && count !== undefined && count < requests;
		return [[label, partial ? `已知 ${tokens.toLocaleString()}（${count}/${requests} 次）` : tokens.toLocaleString()]];
	});
}

/** 只展示上游明确报告的未命中信息，不用实际读写量推算损失。 */
export function cacheLossDetails(diagnostic?: ICacheDiagnostic): { previous?: string; current?: string; reason?: string } {
	if (diagnostic?.type !== 'cache_miss') return {};
	const { reusableTokens, missedTokens, reason } = diagnostic;
	return {
		...(reusableTokens != null && { previous: `上次可复用 ${reusableTokens.toLocaleString()} Token` }),
		...(missedTokens != null && { current: `本次预计损失 ${missedTokens.toLocaleString()} Token` }),
		...(reason && Object.hasOwn(CACHE_MISS_REASONS, reason) && { reason: CACHE_MISS_REASONS[reason] }),
	};
}
