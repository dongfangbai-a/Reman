import type { IUsageGroup, IUsageSummary, IUsageTotals, UsageGranularity, UsageRange } from '../../api/types.ts';
import { formatPercent, formatTokens, outputSpeedInfo } from '../../lib/format.ts';

export const USAGE_RANGES: readonly { readonly key: UsageRange; readonly label: string }[] = [
	{ key: 'today', label: '今天' },
	{ key: '24h', label: '24 小时' },
	{ key: '7d', label: '7 天' },
	{ key: '30d', label: '30 天' },
	{ key: 'all', label: '全部' },
];

export function totalTokens(usage: Pick<IUsageTotals, 'inputTokens' | 'outputTokens'>): number {
	return usage.inputTokens + usage.outputTokens;
}

export function uncachedInput(usage: Pick<IUsageTotals, 'inputTokens' | 'cachedTokens'>): number {
	return Math.max(usage.inputTokens - usage.cachedTokens, 0);
}

export function completeCacheCoverage(usage: Pick<IUsageTotals, 'requests' | 'inputReports' | 'cachedReports'>): boolean {
	return usage.inputReports === usage.requests && usage.cachedReports === usage.requests;
}

export function hitRate(usage: Pick<IUsageTotals, 'inputTokens' | 'cachedTokens'> & Partial<Pick<IUsageTotals, 'requests' | 'inputReports' | 'cachedReports'>>): number | null {
	const complete = usage.requests === undefined || usage.inputReports === usage.requests && usage.cachedReports === usage.requests;
	return complete && usage.inputTokens > 0 ? usage.cachedTokens / usage.inputTokens : null;
}

export function usageValue(value: number, reports: number, requests: number, exact = false): string {
	if (!reports) return '';
	const count = exact ? `${value.toLocaleString()} token` : formatUsageTokens(value);
	return reports < requests ? `已知 ${count}` : count;
}

export function completeTokenCoverage(usage: IUsageTotals): boolean {
	return usage.inputReports === usage.requests && usage.outputReports === usage.requests;
}

export function totalUsageValue(usage: IUsageTotals): string {
	if (!usage.inputReports && !usage.outputReports) return '';
	const count = formatUsageTokens(totalTokens(usage));
	return completeTokenCoverage(usage) ? count : `已知 ${count}`;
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

/** 模型速度图与用量表共用同一份数据，不改变原顺序；没有有效样本的模型排在最后。 */
export function modelSpeedRows(groups: readonly IUsageGroup[]) {
	const rows = groups.map(group => ({ group, speed: outputSpeedInfo(group.outputSpeed, group.requests) }));
	rows.sort((a, b) => (b.speed?.rate ?? 0) - (a.speed?.rate ?? 0) || a.group.key.localeCompare(b.group.key));
	const max = rows[0]?.speed?.rate;
	return rows.map(({ group, speed }) => ({ group, speed, fraction: speed && max ? speed.rate / max : 0 }));
}

/** 很多请求只有极少数计时（或缺报）时，保留不为零和未完全覆盖的区别。 */
export function timingCoverage(timed: number, requests: number): string {
	const ratio = timed / requests;
	if (timed > 0 && ratio < 0.0001) return '<0.01%';
	if (timed < requests && ratio > 0.9999) return '>99.99%';
	return formatPercent(ratio);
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
	readonly hour: number;
	readonly minute: number;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function dateParts(timestamp: number, timeZone: string): IDateParts {
	let formatter = dateFormatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
		dateFormatters.set(timeZone, formatter);
	}
	const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
	return { year: Number(parts['year']), month: Number(parts['month']), day: Number(parts['day']), hour: Number(parts['hour']), minute: Number(parts['minute']) };
}

/** 本地钟点，写成 18:00。 */
function clockLabel(date: IDateParts): string {
	return `${String(date.hour).padStart(2, '0')}:${String(date.minute).padStart(2, '0')}`;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
const HOUR_MS = 60 * 60 * 1000;

/** 某个时刻在时区里的缩写，如 CDT、CST、GMT+8。 */
function zoneName(timestamp: number, timeZone: string): string {
	let formatter = zoneFormatters.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' });
		zoneFormatters.set(timeZone, formatter);
	}
	return formatter.formatToParts(new Date(timestamp)).find(part => part.type === 'timeZoneName')?.value ?? '';
}

function sameClock(left: IDateParts, right: IDateParts): boolean {
	return left.year === right.year && left.month === right.month && left.day === right.day && left.hour === right.hour && left.minute === right.minute;
}

/** 这个时刻的本地钟点在夏令时回拨那天出现了两次（前后一小时同一个钟点）：要带时区缩写才能分清是哪一次。 */
function repeatedClock(timestamp: number, timeZone: string): boolean {
	const parts = dateParts(timestamp, timeZone);
	return sameClock(parts, dateParts(timestamp - HOUR_MS, timeZone)) || sameClock(parts, dateParts(timestamp + HOUR_MS, timeZone));
}

/** 钟点文本；回拨那天重复的小时带上时区缩写（如 01:00 CDT）。 */
function clockText(timestamp: number, timeZone: string): string {
	const clock = clockLabel(dateParts(timestamp, timeZone));
	return repeatedClock(timestamp, timeZone) ? `${clock} ${zoneName(timestamp, timeZone)}` : clock;
}

/** 小时桶在横轴上的短标签：只写钟点（窄图用）。 */
export function bucketClock(start: number, timeZone: string): string {
	return clockText(start, timeZone);
}

/** 横轴标签：时显示月/日和钟点，日/周显示月/日，月显示年/月，年显示年。 */
export function bucketLabel(start: number, granularity: UsageGranularity, timeZone: string): string {
	const date = dateParts(start, timeZone);
	if (granularity === 'hour') return `${date.month}/${date.day} ${clockText(start, timeZone)}`;
	if (granularity === 'year') return String(date.year);
	if (granularity === 'month') return `${date.year}/${date.month}`;
	return `${date.month}/${date.day}`;
}

/** 首末刻度靠边，其余对准柱心。柱子数量不能整除时，按实际间距减少刻度，不省略末尾时间。 */
export function trendAxisLabels(points: readonly { start: number }[], granularity: UsageGranularity, timeZone: string, width: number) {
	const clockOnly = granularity === 'hour' && width < 420;
	const limit = width < 420 && !clockOnly ? 4 : 7;
	for (let size = Math.min(points.length, limit); size > 0; size--) {
		const labels: { index: number; text: string }[] = [];
		let nextLeft = 0;
		for (let i = 0; i < size; i++) {
			const index = size === 1 ? 0 : Math.round(i * (points.length - 1) / (size - 1));
			const { start } = points[index]!;
			const text = clockOnly ? bucketClock(start, timeZone) : bucketLabel(start, granularity, timeZone);
			// 11px 等宽数字按每字符 7px 预留，包含回拨时的时区后缀，无需测量 DOM。
			const length = text.length * 7;
			const left = i === 0 ? 0 : i === size - 1 ? width - length : (index + 0.5) / points.length * width - length / 2;
			if (size > 2 && left < nextLeft) break;
			labels.push({ index, text });
			nextLeft = left + length + 8;
		}
		if (labels.length === size) return labels;
	}
	return [];
}

/** tooltip 的完整时间范围；end 是不含的下一桶边界。 */
export function bucketRangeLabel(start: number, end: number, granularity: UsageGranularity, timeZone: string): string {
	const from = dateParts(start, timeZone);
	if (granularity === 'hour') {
		const to = dateParts(end, timeZone);
		const toText = to.year !== from.year
			? `${to.year} 年 ${to.month} 月 ${to.day} 日 ${clockText(end, timeZone)}`
			: to.month !== from.month || to.day !== from.day
				? `${to.month} 月 ${to.day} 日 ${clockText(end, timeZone)}`
				: clockText(end, timeZone);
		return `${from.year} 年 ${from.month} 月 ${from.day} 日 ${clockText(start, timeZone)} – ${toText}`;
	}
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
