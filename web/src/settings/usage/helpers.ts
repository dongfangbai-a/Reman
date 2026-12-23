import type { IUsageSummary, IUsageTotals, UsageGranularity, UsageRange } from '../../api/types.ts';
import { formatPercent, formatTokens } from '../../lib/format.ts';

export const USAGE_RANGES: readonly { readonly key: UsageRange; readonly label: string }[] = [
	{ key: '7d', label: '近 7 天' },
	{ key: '30d', label: '近 30 天' },
	{ key: 'all', label: '全部' },
];

export function totalTokens(usage: Pick<IUsageTotals, 'inputTokens' | 'outputTokens'>): number {
	return usage.inputTokens + usage.outputTokens;
}

export function uncachedInput(usage: Pick<IUsageTotals, 'inputTokens' | 'cachedTokens'>): number {
	return Math.max(usage.inputTokens - usage.cachedTokens, 0);
}

export function hitRate(usage: Pick<IUsageTotals, 'inputTokens' | 'cachedTokens'>): number | null {
	return usage.inputTokens > 0 ? usage.cachedTokens / usage.inputTokens : null;
}

export function successRate(usage: Pick<IUsageSummary, 'requests' | 'failedRequests'>): number | null {
	const total = usage.requests + usage.failedRequests;
	return total > 0 ? usage.requests / total : null;
}

export function averageTokens(value: number, requests: number): number | null {
	return requests > 0 ? value / requests : null;
}

export function outputShare(usage: Pick<IUsageTotals, 'inputTokens' | 'outputTokens'>): number | null {
	const total = totalTokens(usage);
	return total > 0 ? usage.outputTokens / total : null;
}

export function tokenShare(group: Pick<IUsageTotals, 'inputTokens' | 'outputTokens'>, totals: Pick<IUsageTotals, 'inputTokens' | 'outputTokens'>): number {
	const total = totalTokens(totals);
	return total > 0 ? totalTokens(group) / total : 0;
}

export function percentDelta(current: number, previous: number): number | null {
	return previous > 0 ? (current - previous) / previous * 100 : null;
}

export function pointsDelta(current: number | null, previous: number | null): number | null {
	return current !== null && previous !== null ? (current - previous) * 100 : null;
}

export function deltaText(delta: number, unit: 'percent' | 'points'): string {
	const rounded = Number(Math.abs(delta).toFixed(1));
	const sign = rounded === 0 ? '' : delta > 0 ? '+' : '-';
	return unit === 'points' ? `${sign}${rounded} 百分点` : `${sign}${rounded}%`;
}

/** 用量页的数字：十亿以上写成 6.93B、12.3B、123B，以下沿用 k、M；不会出现「1000M」。 */
export function formatUsageTokens(count: number): string {
	if (count < 999_950_000) return formatTokens(count);
	const billions = count / 1_000_000_000;
	return `${billions >= 100 ? billions.toFixed(0) : billions >= 10 ? billions.toFixed(1) : billions.toFixed(2)}B`;
}

interface IDateParts {
	readonly year: number;
	readonly month: number;
	readonly day: number;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function dateParts(timestamp: number, timeZone: string): IDateParts {
	let formatter = dateFormatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
		dateFormatters.set(timeZone, formatter);
	}
	const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
	return { year: Number(parts['year']), month: Number(parts['month']), day: Number(parts['day']) };
}

/** 横轴标签：日/周显示月/日，月显示年/月，年显示年。 */
export function bucketLabel(start: number, granularity: UsageGranularity, timeZone: string): string {
	const date = dateParts(start, timeZone);
	if (granularity === 'year') return String(date.year);
	if (granularity === 'month') return `${date.year}/${date.month}`;
	return `${date.month}/${date.day}`;
}

/** tooltip 的完整时间范围；end 是不含的下一桶边界。 */
export function bucketRangeLabel(start: number, end: number, granularity: UsageGranularity, timeZone: string): string {
	const from = dateParts(start, timeZone);
	if (granularity === 'day') return `${from.year} 年 ${from.month} 月 ${from.day} 日`;
	if (granularity === 'month') return `${from.year} 年 ${from.month} 月`;
	if (granularity === 'year') return `${from.year} 年`;
	const to = dateParts(end - 1, timeZone);
	return `${from.month} 月 ${from.day} 日 – ${to.month} 月 ${to.day} 日`;
}

/** 某个时刻在传入时区里是星期几。 */
export function weekdayNameOf(timestamp: number, timeZone: string): string {
	const date = dateParts(timestamp, timeZone);
	return WEEKDAY_NAMES[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()]!;
}
