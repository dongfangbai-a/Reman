import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, X } from 'lucide-react';
import { Fragment, memo } from 'react';
import clsx from 'clsx';
import type { IUsageKindGroup, IUsageSummary } from '../../api/types.ts';
import { cacheFacts } from '../../lib/cacheUsage.ts';
import { formatPercent } from '../../lib/format.ts';
import { IconButton } from '../../ui/Button.tsx';
import { completeCacheCoverage, completeTokenCoverage, formatUsageTokens, totalTokens, totalUsageValue, uncachedInput, usageValue } from './helpers.ts';

const CACHED_COLOR = 'var(--c-usage-cached)';
const UNCACHED_COLOR = 'var(--c-usage-uncached)';
const OUTPUT_COLOR = 'var(--c-usage-output)';
const RESPONSE_COLOR = 'var(--c-usage-response)';
const OPTIMIZATION_COLOR = 'var(--c-usage-optimization)';
const RADIUS = 51;
const STROKE = 12;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** 只有全部成功请求都可拆分时，才把未命中输入分成写入与普通输入。 */
export const TokenComposition = memo(function TokenComposition({ totals }: { readonly totals: IUsageSummary }) {
	const total = totalTokens(totals);
	const cacheComplete = totals.inputTokens > 0 && completeCacheCoverage(totals);
	const totalLabel = totalUsageValue(totals);
	const totalComplete = completeTokenCoverage(totals);
	const facts = cacheFacts(totals, totals.requests);
	if (!totals.inputReports && !totals.outputReports) {
		return facts.length ? <section className="min-w-0 rounded-xl border border-line bg-raised p-4 shadow-xs">
			<h2 className="font-semibold">缓存明细</h2>
			<CacheDetails facts={facts} />
		</section> : null;
	}
	const split = totals.plainInputReports === totals.requests && totals.cacheWriteReports === totals.requests;
	const cached = Math.min(totals.cachedTokens, totals.inputTokens);
	const uncached = uncachedInput(totals);
	const input = cacheComplete ? [
		{ key: 'cached', label: '缓存命中输入', value: cached, labelValue: formatUsageTokens(cached), color: CACHED_COLOR },
		...split ? [
			{ key: 'write', label: '缓存写入', value: totals.cacheWriteTokens!, labelValue: formatUsageTokens(totals.cacheWriteTokens!), color: OPTIMIZATION_COLOR },
			{ key: 'plain', label: '普通输入', value: totals.plainInputTokens!, labelValue: formatUsageTokens(totals.plainInputTokens!), color: UNCACHED_COLOR },
		] : [{ key: 'uncached', label: '未命中输入', value: uncached, labelValue: formatUsageTokens(uncached), color: UNCACHED_COLOR }],
	] : [{ key: 'input', label: '输入', value: totals.inputTokens, labelValue: usageValue(totals.inputTokens, totals.inputReports, totals.requests), color: 'var(--c-line-strong)' }];
	const segments = [
		...(totals.inputReports ? input : []),
		...(totals.outputReports ? [{ key: 'output', label: '输出', value: totals.outputTokens, labelValue: usageValue(totals.outputTokens, totals.outputReports, totals.requests), color: OUTPUT_COLOR }] : []),
	];
	let offset = 0;
	const summary = `总 Token ${totalLabel}，${segments.map(segment => `${segment.label} ${segment.labelValue}`).join('，')}`;

	return (
		<section className="@container min-w-0 rounded-xl border border-line bg-raised p-4 shadow-xs">
			<div className="flex items-center justify-between gap-2">
				<h2 className="font-semibold">Token 构成</h2>
				{facts.length > 0 && <CachePopover facts={facts} />}
			</div>
			<div className="mt-3 flex items-center gap-5 @max-[22rem]:gap-3 @max-[19.5rem]:flex-col">
				<div className="relative size-[7.25rem] shrink-0 @max-[22rem]:size-26 @max-[19.5rem]:size-28">
					<svg viewBox="0 0 120 120" className="size-full -rotate-90" role="img" aria-label={summary}>
						<circle cx="60" cy="60" r={RADIUS} fill="none" strokeWidth={STROKE} style={{ stroke: 'var(--c-line)' }} />
						{total > 0 && segments.map(segment => {
							if (segment.value <= 0) return null;
							const fraction = segment.value / total;
							const length = fraction * CIRCUMFERENCE;
							const dashOffset = -offset * CIRCUMFERENCE;
							offset += fraction;
							return (
								<circle
									key={segment.key}
									cx="60" cy="60" r={RADIUS} fill="none" strokeWidth={STROKE}
									strokeDasharray={`${length} ${CIRCUMFERENCE - length}`}
									strokeDashoffset={dashOffset}
									style={{ stroke: segment.color }}
								/>
							);
						})}
					</svg>
					<div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
						{!totalComplete && <span className="text-xs text-usage-aux">已知</span>}
						<span className="text-[19px] font-semibold leading-tight tabular-nums">{formatUsageTokens(total)}</span>
					</div>
				</div>
				<div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-3 text-xs @max-[19.5rem]:w-full">
					{segments.map(segment => (
						<Fragment key={segment.key}>
							<span className="flex min-w-0 items-center gap-2 text-fg">
								<span aria-hidden className="size-[9px] shrink-0 rounded-[3px]" style={{ backgroundColor: segment.color }} />
								<span className="truncate">{segment.label}</span>
							</span>
							<span className="text-right text-[13px] font-semibold tabular-nums text-fg">{segment.labelValue}</span>
							<span className="w-12 text-right tabular-nums text-usage-aux"><span className="sr-only">占总 Token </span>{totalComplete && total > 0 ? formatPercent(segment.value / total) : '—'}</span>
						</Fragment>
					))}
				</div>
			</div>
		</section>
	);
});

function CachePopover({ facts }: { facts: ReturnType<typeof cacheFacts> }) {
	return (
		<Popover.Root>
			<Popover.Trigger className="group -my-1 inline-flex min-h-8 items-center gap-1 rounded-md px-1 text-xs text-usage-pick hover:bg-usage-fill focus-visible:outline-2 focus-visible:outline-accent data-[state=open]:bg-usage-fill">
				缓存明细<ChevronDown size={14} aria-hidden className="group-data-[state=open]:rotate-180" />
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content aria-label="缓存明细" align="end" sideOffset={6} collisionPadding={12}
					className="z-50 max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-xl border border-line bg-raised p-4 shadow-lg">
					<div className="flex items-center justify-between">
						<h3 className="font-semibold">缓存明细</h3>
						<Popover.Close asChild><IconButton label="关闭缓存明细" className="-my-1 size-7"><X size={15} /></IconButton></Popover.Close>
					</div>
					<CacheDetails facts={facts} />
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

function CacheDetails({ facts }: { facts: ReturnType<typeof cacheFacts> }) {
	return (
		<div className="mt-2 text-xs text-fg-2">
			<dl className="space-y-2 tabular-nums">
				{facts.map(([name, value]) => <div key={name} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"><dt>{name}</dt><dd className="ml-auto text-right font-medium text-fg">{value}</dd></div>)}
			</dl>
			<p className="mt-3 border-t border-line pt-2 leading-5 text-usage-aux">缓存读写已计入输入。三项数据齐全时，输入减去缓存读写即为普通输入。</p>
		</div>
	);
}

/** 请求构成：对话回复和上下文整理的完成请求数、Token 占比（一根堆叠条），以及失败请求数。 */
export const RequestComposition = memo(function RequestComposition({ totals, byKind }: {
	readonly totals: IUsageSummary;
	readonly byKind: readonly IUsageKindGroup[];
}) {
	const response = byKind.find(item => item.key === 'response');
	const optimization = byKind.find(item => item.key === 'optimization');
	const completed = totals.requests;
	const rows = [
		{ key: 'response', label: '对话回复', requests: response?.requests ?? 0, tokens: response ? totalUsageValue(response) : '', color: RESPONSE_COLOR },
		{ key: 'optimization', label: '上下文整理', requests: optimization?.requests ?? 0, tokens: optimization ? totalUsageValue(optimization) : '', color: OPTIMIZATION_COLOR },
	];
	const responseShare = completed > 0 ? rows[0]!.requests / completed : 0;

	return (
		<section className="@container min-w-0 rounded-xl border border-line bg-raised p-4 shadow-xs only:col-span-full">
			<div className="flex items-baseline justify-between gap-2">
				<h2 className="font-semibold">请求构成</h2>
				<span className="text-xs text-usage-aux">成功 {completed.toLocaleString()} 次</span>
			</div>
			<div className="mt-3.5 flex h-2.5 overflow-hidden rounded-[3px] bg-selected" aria-hidden>
				{/* 没有成功请求时两段都不画：只留轨道，不然「成功 0 次」下面会是一条满格的「上下文整理」。 */}
				{completed > 0 && (
					<>
						<div className="h-full" style={{ width: `${responseShare * 100}%`, backgroundColor: RESPONSE_COLOR }} />
						<div className="h-full shadow-[inset_1px_0_0_var(--c-raised)]" style={{ width: `${(1 - responseShare) * 100}%`, backgroundColor: OPTIMIZATION_COLOR }} />
					</>
				)}
			</div>
			<div className="mt-2.5 grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-x-2.5 gap-y-1.5 text-xs @max-[19.5rem]:grid-cols-[minmax(0,1fr)_auto_3.4rem_3.1rem] @max-[19.5rem]:gap-x-1.5">
				{rows.map(row => (
					<Fragment key={row.key}>
						<span className="flex min-w-0 items-center gap-2 text-fg">
							<span aria-hidden className="size-[9px] shrink-0 rounded-[3px]" style={{ backgroundColor: row.color }} />
							<span className="truncate">{row.label}</span>
						</span>
						<span className="text-right text-[13px] font-semibold tabular-nums text-fg">{row.requests.toLocaleString()} 次</span>
						<span className="text-right tabular-nums text-usage-aux">{row.tokens}</span>
						<span className="w-12 text-right tabular-nums text-usage-aux @max-[19.5rem]:w-auto">{completed > 0 ? formatPercent(row.requests / completed) : '—'}</span>
					</Fragment>
				))}
			</div>
			<div className="mt-2.5 flex items-center justify-between border-t border-line pt-2 text-xs text-usage-aux">
				<span>失败请求</span>
				<span className={clsx('tabular-nums', totals.failedRequests > 0 ? 'font-semibold text-attention' : undefined)}>{totals.failedRequests.toLocaleString()} 次</span>
			</div>
		</section>
	);
});
