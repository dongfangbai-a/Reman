import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { CircleAlert, LoaderCircle, WifiOff } from 'lucide-react';
import { useMembers } from '../api/queries.ts';
import { USAGE_OVERVIEW_POLL_MS, useUsageOverview } from '../api/usage.ts';
import type { IUsageOverview, UsageRange } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { shortTime } from '../lib/format.ts';
import { usePageInForeground } from '../lib/usePageInForeground.ts';
import { BackLink } from '../ui/BackLink.tsx';
import { Button } from '../ui/Button.tsx';
import { Choice } from '../ui/Choice.tsx';
import { RequestComposition, TokenComposition } from './usage/UsageComposition.tsx';
import { USAGE_RANGES } from './usage/helpers.ts';
import { UsageKpiCards } from './usage/UsageKpiCards.tsx';
import { UsageRankingTable } from './usage/UsageRankingTable.tsx';
import { UsageTrendChart } from './usage/UsageTrendChart.tsx';

function browserTimeZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	} catch {
		return 'UTC';
	}
}

function rangeLabel(range: UsageRange): string {
	return USAGE_RANGES.find(item => item.key === range)?.label ?? range;
}

/**
 * 用量：模型服务返回的真实 token，按模型、按成员拆开。
 * 上下文里那根「用了多少」的环是估算（为了决定要不要压缩），这里是按它算钱的数字，两者不是一回事。
 */
export function UsageSettings() {
	const [range, setRange] = useState<UsageRange>('24h');
	// 时区固定为进入页面时的浏览器时区，避免页面上显示的时间范围和请求参数对不上。
	const timeZone = useMemo(browserTimeZone, []);
	const overview = useUsageOverview(range, timeZone, 'auto');
	const members = useMembers();
	// 上一次成功取到的数据和取到的时间放在一起：切换范围失败、断网或请求被取消时退回这一份，并标明是哪个范围的。
	const last = useRef<{ data: IUsageOverview; updatedAt: number } | undefined>(undefined);
	useEffect(() => {
		if (overview.data && !overview.isPlaceholderData && overview.dataUpdatedAt > 0) last.current = { data: overview.data, updatedAt: overview.dataUpdatedAt };
	}, [overview.data, overview.isPlaceholderData, overview.dataUpdatedAt]);
	const current = overview.data && !overview.isPlaceholderData ? { data: overview.data, updatedAt: overview.dataUpdatedAt } : last.current;
	const data = current?.data;
	const otherRange = data && data.range !== range ? data.range : null;
	const errorText = overview.error ? errorMessage(overview.error) : null;
	const offline = overview.isPaused;
	// 显示的还是别的范围的数据，又没有出错或断网：这个范围的结果还没到（页面在后台时请求已经取消，回来才接着取）。
	const loadingRange = otherRange !== null && !errorText && !offline;
	const retry = () => { void overview.refetch(); };

	return (
		<div className="flex h-full min-h-0 flex-col bg-pane">
			<header className="shrink-0 border-b border-line bg-pane">
				{/* 一行工具条：范围按钮和倒计时靠右。手机上返回链接独占一行（宽屏它是隐藏的）。宽屏这一行在右上角功能区开关的下面，右边要让出开关的宽度。 */}
				<div className="mx-auto flex max-w-[96rem] flex-wrap items-center justify-end gap-x-3 gap-y-2 px-3 py-2 md:px-8 md:pr-[max(2rem,calc(var(--toggles,0px)_+_0.5rem))] [&>a]:mb-0 [&>a]:min-h-9 [&>a]:w-full">
					<BackLink to="/settings" label="设置" />
					<div role="radiogroup" aria-label="时间范围" className="flex gap-1.5 [&_button]:h-9">
						{USAGE_RANGES.map(item => (
							<Choice key={item.key} checked={range === item.key} onClick={() => setRange(item.key)}>{item.label}</Choice>
						))}
					</div>
					{/* 切换范围时整个倒计时重挂：切到已有新鲜缓存的范围不会发请求，但查询的定时器会从切换那一刻重新起算。 */}
					<RefreshCountdown key={range} fetching={overview.isFetching} offline={offline} updatedAt={current?.updatedAt ?? 0} />
				</div>
			</header>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto max-w-[96rem] px-3 pt-3 pb-4 md:px-8 md:pt-4 md:pb-6">
					{!data ? errorText ? (
						<div className="rounded-xl border border-line bg-raised p-6 text-center shadow-xs">
							<CircleAlert size={20} className="mx-auto text-danger" aria-hidden />
							<p className="mt-2 text-[13px] text-fg-2">加载用量数据失败：{errorText}</p>
							<Button className="mt-4" onClick={retry}>重试</Button>
						</div>
					) : offline ? (
						<div className="rounded-xl border border-line bg-raised p-6 text-center shadow-xs">
							<WifiOff size={20} className="mx-auto text-fg-3" aria-hidden />
							<p className="mt-2 text-[13px] text-fg-2">网络已断开，恢复连接后会自动加载用量数据。</p>
						</div>
					) : <UsageSkeleton /> : (
						<div className="@container/page relative space-y-4">
							{errorText && (
								<div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/40 bg-danger-soft px-4 py-2.5 text-xs text-danger">
									<span className="flex min-w-0 items-center gap-1.5">
										<CircleAlert size={14} className="shrink-0" aria-hidden />
										{otherRange ? `刷新失败：${errorText}，当前显示上次「${rangeLabel(otherRange)}」数据` : `刷新失败：${errorText}，当前显示上次数据`}
									</span>
									<Button className="h-9" onClick={retry}>重试</Button>
								</div>
							)}
							{!errorText && offline && (
								<div role="status" className="flex items-center gap-1.5 rounded-xl border border-line bg-raised px-4 py-2.5 text-xs text-fg-2 shadow-xs">
									<WifiOff size={14} className="shrink-0 text-warning" aria-hidden />
									{otherRange ? `网络已断开，恢复后自动加载「${rangeLabel(range)}」；当前显示上次「${rangeLabel(otherRange)}」数据` : '网络已断开，恢复后自动更新'}
								</div>
							)}
							<UsageKpiCards totals={data.totals} previous={data.previous} />
							<div className="grid grid-cols-1 gap-4 @[72rem]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
								<UsageTrendChart series={data.series} granularity={data.granularity} until={data.until} timeZone={data.timeZone} />
								<div className="grid grid-cols-1 gap-4 @[48rem]:grid-cols-2 @[72rem]:grid-cols-1 @[72rem]:grid-rows-2">
									{(data.totals.inputReports > 0 || data.totals.outputReports > 0) && <TokenComposition totals={data.totals} />}
									<RequestComposition totals={data.totals} byKind={data.byKind} />
								</div>
							</div>
							<div className="grid grid-cols-1 gap-4 @[72rem]:grid-cols-2">
								<UsageRankingTable title="按模型" label="模型" unit="个模型" kind="model" groups={data.models} totals={data.totals} />
								<UsageRankingTable title="按成员" label="成员" unit="位成员" kind="member" groups={data.members} totals={data.totals} members={members.data} />
							</div>
							{loadingRange && <div className="absolute inset-0 z-20 rounded-xl bg-pane/70" aria-hidden />}
						</div>
					)}
				</div>
			</div>
			{loadingRange && (
				<div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center p-4" role="status" aria-live="polite">
					<span className="rounded-full border border-line bg-raised px-3 py-1.5 text-[13px] font-medium text-fg-2 shadow-sm">
						正在加载新范围…
					</span>
				</div>
			)}
		</div>
	);
}

/** 顶部右侧的自动更新倒计时：每秒跳一次，只重画这一小块。 */
function RefreshCountdown({ fetching, offline, updatedAt }: { readonly fetching: boolean; readonly offline: boolean; readonly updatedAt: number }) {
	const active = usePageInForeground();
	const [now, setNow] = useState(() => Date.now());
	// 查询的定时器在每次请求结束、每次回到前台（没到刷新时间就回来时不补查）、以及每次切换范围时重新起算，倒计时跟着这三个时刻走。
	const [base, setBase] = useState(() => Date.now());
	useEffect(() => { if (!fetching) setBase(Date.now()); }, [fetching]);
	useEffect(() => { if (active) setBase(Date.now()); }, [active]);
	useEffect(() => {
		if (!active) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	const remaining = Math.min(USAGE_OVERVIEW_POLL_MS / 1000, Math.max(0, Math.ceil((base + USAGE_OVERVIEW_POLL_MS - now) / 1000)));
	const text = fetching ? '更新中' : offline ? '等待网络' : !active ? '已暂停' : `${remaining}s`;
	return (
		<div className="flex min-w-[3.5rem] items-center justify-end gap-1.5 text-xs tabular-nums text-fg-3" title={`每 60 秒自动更新 · 上次更新 ${updatedAt > 0 ? shortTime(updatedAt) : '—'}`}>
			<LoaderCircle size={12} aria-hidden className={clsx(fetching ? 'animate-spin motion-reduce:animate-none' : 'opacity-0')} />
			<span>{text}</span>
		</div>
	);
}

function UsageSkeleton() {
	return (
		<div className="@container space-y-4" aria-busy="true" aria-label="正在加载用量数据">
			<div className="grid grid-cols-2 gap-3 @[48rem]:grid-cols-3 @[72rem]:grid-cols-5">
				{Array.from({ length: 5 }, (_, index) => (
					<div key={index} className={clsx('h-[6.75rem] animate-pulse rounded-xl border border-line bg-raised shadow-xs motion-reduce:animate-none', index === 4 && 'col-span-2 @[72rem]:col-span-1')} />
				))}
			</div>
			<div className="grid grid-cols-1 gap-4 @[72rem]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
				<div className="min-w-0 h-80 animate-pulse rounded-xl border border-line bg-raised shadow-xs motion-reduce:animate-none" />
				<div className="grid grid-cols-1 gap-4 @[48rem]:grid-cols-2 @[72rem]:grid-cols-1">
					<div className="h-52 animate-pulse rounded-xl border border-line bg-raised shadow-xs motion-reduce:animate-none" />
					<div className="h-52 animate-pulse rounded-xl border border-line bg-raised shadow-xs motion-reduce:animate-none" />
				</div>
			</div>
			<div className="grid grid-cols-1 gap-4 @[72rem]:grid-cols-2">
				<div className="min-w-0 h-64 animate-pulse rounded-xl border border-line bg-raised shadow-xs motion-reduce:animate-none" />
				<div className="h-64 animate-pulse rounded-xl border border-line bg-raised shadow-xs motion-reduce:animate-none" />
			</div>
		</div>
	);
}
