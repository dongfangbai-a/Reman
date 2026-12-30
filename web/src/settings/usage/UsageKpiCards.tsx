import { memo, type ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import type { IUsageSummary } from '../../api/types.ts';
import { formatPercent } from '../../lib/format.ts';
import {
	averageTokens, completeCacheCoverage, completeTokenCoverage, deltaText, formatUsageTokens, hitRate, outputShare, percentDelta, pointsDelta, successRate, totalTokens, totalUsageValue, uncachedInput, usageValue,
} from './helpers.ts';

interface IKpiCardProps {
	readonly label: string;
	readonly value: string;
	readonly title: string;
	readonly detail: ReactNode;
	readonly hasPrevious: boolean;
	readonly delta: { readonly value: number; readonly unit: 'percent' | 'points' } | null;
}

/** 首行 5 张 KPI 卡：请求、输入、输出、缓存命中率、总 Token。 */
export const UsageKpiCards = memo(function UsageKpiCards({ totals, previous }: { readonly totals: IUsageSummary; readonly previous: IUsageSummary | null }) {
	const totalRequests = totals.requests + totals.failedRequests;
	const previousTotalRequests = previous ? previous.requests + previous.failedRequests : null;
	const rate = successRate(totals);
	const averageInput = averageTokens(totals.inputTokens, totals.inputReports);
	const complete = completeTokenCoverage(totals);
	const averageTotal = complete ? averageTokens(totalTokens(totals), totals.requests) : null;
	const cacheRate = hitRate(totals);
	const rateDelta = pointsDelta(cacheRate, previous ? hitRate(previous) : null);
	const inputDelta = previous && totals.inputReports === totals.requests && previous.inputReports === previous.requests ? percentDelta(totals.inputTokens, previous.inputTokens) : null;
	const outputDelta = previous && totals.outputReports === totals.requests && previous.outputReports === previous.requests ? percentDelta(totals.outputTokens, previous.outputTokens) : null;
	const requestDelta = previous && previousTotalRequests !== null && previousTotalRequests > 0
		? percentDelta(totalRequests, previousTotalRequests) : null;
	const totalDelta = previous && complete && completeTokenCoverage(previous) ? percentDelta(totalTokens(totals), totalTokens(previous)) : null;
	const share = complete ? outputShare(totals) : null;
	const hasPrevious = previous !== null;

	const cards: IKpiCardProps[] = [
		{
			label: '请求总数',
			value: totalRequests.toLocaleString(),
			title: `成功 ${totals.requests.toLocaleString()} 次，失败 ${totals.failedRequests.toLocaleString()} 次`,
			detail: (
				<>
					成功 {totals.requests.toLocaleString()} · 失败 <span className={totals.failedRequests > 0 ? 'text-attention' : undefined}>{totals.failedRequests.toLocaleString()}</span> · 成功率 {rate === null ? '—' : formatPercent(rate)}
				</>
			),
			hasPrevious,
			delta: requestDelta === null ? null : { value: requestDelta, unit: 'percent' },
		},
		{
			label: totals.inputReports < totals.requests ? '已知输入 Token' : '输入 Token',
			value: formatUsageTokens(totals.inputTokens),
			title: `输入 ${usageValue(totals.inputTokens, totals.inputReports, totals.requests, true)}`,
			detail: averageInput === null ? null : <>平均 {formatUsageTokens(Math.round(averageInput))}</>,
			hasPrevious,
			delta: inputDelta === null ? null : { value: inputDelta, unit: 'percent' },
		},
		{
			label: totals.outputReports < totals.requests ? '已知输出 Token' : '输出 Token',
			value: formatUsageTokens(totals.outputTokens),
			title: `输出 ${usageValue(totals.outputTokens, totals.outputReports, totals.requests, true)}`,
			detail: share === null ? null : <>占总 Token {formatPercent(share)}</>,
			hasPrevious,
			delta: outputDelta === null ? null : { value: outputDelta, unit: 'percent' },
		},
		{
			label: '缓存命中率',
			value: cacheRate === null ? '' : formatPercent(cacheRate),
			title: `命中缓存 ${usageValue(totals.cachedTokens, totals.cachedReports, totals.requests, true)} / 输入 ${usageValue(totals.inputTokens, totals.inputReports, totals.requests, true)}`,
			detail: completeCacheCoverage(totals) ? <>命中 {formatUsageTokens(totals.cachedTokens)} · 未命中 {formatUsageTokens(uncachedInput(totals))}</> : null,
			hasPrevious,
			delta: rateDelta === null ? null : { value: rateDelta, unit: 'points' },
		},
		{
			label: '总 Token',
			value: totalUsageValue(totals),
			title: [totals.inputReports && `输入 ${usageValue(totals.inputTokens, totals.inputReports, totals.requests, true)}`,
				totals.outputReports && `输出 ${usageValue(totals.outputTokens, totals.outputReports, totals.requests, true)}`].filter(Boolean).join(' · '),
			detail: averageTotal === null ? null : <>平均每次成功请求 {formatUsageTokens(Math.round(averageTotal))}</>,
			hasPrevious,
			delta: totalDelta === null ? null : { value: totalDelta, unit: 'percent' },
		},
	];

	return (
		<div className="grid grid-cols-2 gap-3 @[48rem]:grid-cols-3 @[72rem]:grid-cols-5">
			{cards.filter((card, index) => card.value && (index !== 1 || totals.inputReports) && (index !== 2 || totals.outputReports)).map(card => (
				<div key={card.label} className={clsx('min-w-0', card.label === '总 Token' && 'col-span-2 @[72rem]:col-span-1')}>
					<KpiCard {...card} />
				</div>
			))}
		</div>
	);
});

function KpiCard({ label, value, title, detail, hasPrevious, delta }: IKpiCardProps) {
	const rounded = delta === null ? null : Number(delta.value.toFixed(1));
	const Icon = rounded === null || rounded === 0 ? Minus : rounded > 0 ? ArrowUpRight : ArrowDownRight;
	return (
		<div className="flex h-full min-w-0 flex-col rounded-xl border border-line bg-raised p-4 shadow-xs">
			<div className="truncate text-xs text-fg-3">{label}</div>
			<div className="mt-1 truncate text-2xl font-semibold tabular-nums" title={title}>{value}</div>
			{detail && <div className="mt-1 text-xs text-fg-3">{detail}</div>}
			{hasPrevious && (
				<div className="mt-auto flex flex-wrap items-center gap-1.5 pt-2 text-[11px]">
					<span className="inline-flex items-center gap-0.5 rounded-full border border-line bg-pane px-1.5 py-0.5 font-medium tabular-nums text-fg-2">
						<Icon size={11} />
						{delta === null ? '—' : deltaText(delta.value, delta.unit)}
					</span>
					<span className="text-fg-3">较上一周期</span>
				</div>
			)}
		</div>
	);
}
