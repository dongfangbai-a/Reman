import {
	memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
	type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react';
import clsx from 'clsx';
import type { IUsageSeriesPoint, UsageGranularity } from '../../api/types.ts';
import { formatPercent } from '../../lib/format.ts';
import { bucketClock, bucketLabel, bucketRangeLabel, completeCacheCoverage, formatUsageTokens, hitRate, totalUsageValue, uncachedInput, usageValue, weekdayNameOf } from './helpers.ts';

type Metric = 'total' | 'input' | 'output' | 'requests';
type SegmentKey = 'cached' | 'uncached' | 'input' | 'output' | 'requests';

interface ISegment {
	readonly key: SegmentKey;
	readonly label: string;
	readonly color: string;
}

const CACHED: ISegment = { key: 'cached', label: '缓存命中输入', color: 'var(--c-usage-cached)' };
const UNCACHED: ISegment = { key: 'uncached', label: '未命中输入', color: 'var(--c-usage-uncached)' };
const INPUT: ISegment = { key: 'input', label: '输入', color: 'var(--c-line-strong)' };
const OUTPUT: ISegment = { key: 'output', label: '输出', color: 'var(--c-usage-output)' };
const REQUESTS: ISegment = { key: 'requests', label: '成功请求', color: 'var(--c-usage-response)' };

const METRICS: readonly { readonly key: Metric; readonly label: string; readonly unit: 'token' | 'count' }[] = [
	{ key: 'total', label: '总 Token', unit: 'token' },
	{ key: 'input', label: '输入', unit: 'token' },
	{ key: 'output', label: '输出', unit: 'token' },
	{ key: 'requests', label: '成功请求', unit: 'count' },
];

/** 每个指标由哪几段堆成；图例、柱子和提示框都从这里来。 */
const SEGMENTS: Record<Metric, readonly ISegment[]> = {
	total: [CACHED, UNCACHED, INPUT, OUTPUT],
	input: [CACHED, UNCACHED, INPUT],
	output: [OUTPUT],
	requests: [REQUESTS],
};

const GRANULARITY_LABEL: Record<UsageGranularity, string> = { hour: '小时', day: '日', week: '周', month: '月', year: '年' };
/** 最后一个还没结束的桶，横轴上叫什么。 */
const PENDING_LABEL: Record<UsageGranularity, string> = { hour: '本小时', day: '今日', week: '本周', month: '本月', year: '本年' };
const TICKS = [1, 0.75, 0.5, 0.25, 0] as const;
const TOOLTIP_WIDTH = 208;
/** 小时粒度的范围文字带年月日和钟点，提示框加宽，免得被截断。 */
const HOUR_TOOLTIP_WIDTH = 288;

function segmentValue(point: IUsageSeriesPoint, key: SegmentKey): number {
	if (key === 'input') return point.inputTokens;
	if (key === 'cached') return Math.min(point.cachedTokens, point.inputTokens);
	if (key === 'uncached') return uncachedInput(point);
	if (key === 'output') return point.outputTokens;
	return point.requests;
}

function pointSegments(point: IUsageSeriesPoint, metric: Metric): readonly ISegment[] {
	const complete = point.inputTokens > 0 && completeCacheCoverage(point);
	return SEGMENTS[metric].filter(({ key }) => {
		if (key === 'requests') return true;
		if (key === 'output') return point.outputReports > 0;
		if (!point.inputReports) return false;
		return key === 'input' ? !complete : complete;
	});
}

function pointMetricLabel(point: IUsageSeriesPoint, metric: Metric, value: number): string {
	const { requests, inputReports, outputReports } = point;
	if (metric === 'requests') return formatMetric(value, 'count');
	if (metric === 'input') return usageValue(value, inputReports, requests);
	if (metric === 'output') return usageValue(value, outputReports, requests);
	return totalUsageValue(point);
}

function formatMetric(value: number, unit: 'token' | 'count'): string {
	return unit === 'token' ? formatUsageTokens(value) : `${value.toLocaleString()} 次`;
}

function niceMax(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	const magnitude = 10 ** Math.floor(Math.log10(value));
	const normalized = value / magnitude;
	const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(item => normalized <= item) ?? 10;
	return step * magnitude;
}

interface IBarSegment extends ISegment {
	readonly value: number;
	readonly labelValue: string;
	/** 占这根柱子的百分比。 */
	readonly height: number;
}

/** 一根柱子在渲染前算好的全部东西；悬停、聚焦时不用再格式化一遍。 */
interface IBar {
	readonly start: number;
	readonly end: number;
	readonly value: number;
	/** 占绘图区高度的百分比。 */
	readonly height: number;
	readonly segments: readonly IBarSegment[];
	readonly range: string;
	readonly weekday: string | null;
	readonly rate: number | null;
	readonly inputLabel: string;
	readonly valueLabel: string;
	readonly requests: number;
	readonly failedRequests: number;
	readonly label: string;
}

interface IBarProps {
	readonly index: number;
	readonly bar: IBar;
	readonly active: boolean;
	readonly pinned: boolean;
	readonly tabStop: boolean;
	readonly pending: boolean;
	readonly register: (index: number, element: HTMLButtonElement | null) => void;
	readonly onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
	readonly onPointerEnter: (index: number, event: ReactPointerEvent<HTMLButtonElement>) => void;
	readonly onPointerLeave: (index: number) => void;
	readonly onFocus: (index: number) => void;
	readonly onBlur: (index: number) => void;
	readonly onClick: (start: number) => void;
	readonly onKeyDown: (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

/** 一根柱子。悬停或选中时只有它和上一根重画，240 根柱子时也一样。 */
const Bar = memo(function Bar({ index, bar, active, pinned, tabStop, pending, register, onPointerDown, onPointerEnter, onPointerLeave, onFocus, onBlur, onClick, onKeyDown }: IBarProps) {
	const setRef = useCallback((element: HTMLButtonElement | null) => register(index, element), [register, index]);
	return (
		<button
			ref={setRef}
			type="button"
			aria-label={pending ? `${bar.label}（进行中）` : bar.label}
			aria-pressed={pinned}
			tabIndex={tabStop ? 0 : -1}
			onPointerDown={onPointerDown}
			onPointerEnter={event => onPointerEnter(index, event)}
			onPointerLeave={() => onPointerLeave(index)}
			onFocus={() => onFocus(index)}
			onBlur={() => onBlur(index)}
			onClick={() => onClick(bar.start)}
			onKeyDown={event => onKeyDown(index, event)}
			className={clsx(
				'relative flex h-full items-end justify-center rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-accent',
				// 背景条比柱子宽 3px，不该挡住相邻的柱子：240 桶时柱子只有一两像素宽。
				active && "before:pointer-events-none before:absolute before:inset-y-0 before:-inset-x-[3px] before:rounded-[4px] before:bg-usage-tint before:content-['']",
			)}
		>
			<span aria-hidden className="pointer-events-none relative mx-auto flex w-full max-w-[31px] flex-col-reverse overflow-hidden" style={{ height: `${bar.height}%` }}>
				{bar.segments.map(segment => segment.value > 0 && (
					<span
						key={segment.key}
						className="block w-full"
						// 还没结束的桶（今天、本周…）用同色斜纹：别把没统计完的数字看成已经降下来了。
						// 斜纹和卡片底色混成不透明色，下面再垫一层实心底色：不支持 color-mix 的浏览器里整条渐变失效，退回实心柱。
						style={pending
							? { height: `${segment.height}%`, backgroundColor: segment.color, backgroundImage: `repeating-linear-gradient(135deg, ${segment.color} 0 3px, color-mix(in srgb, ${segment.color} 45%, var(--c-raised)) 3px 5px)` }
							: { height: `${segment.height}%`, backgroundColor: segment.color }}
					/>
				))}
			</span>
		</button>
	);
});

/** 用量趋势：堆叠柱状图，支持指标切换、鼠标悬停、触屏点按固定和键盘聚焦。 */
export const UsageTrendChart = memo(function UsageTrendChart({ series, granularity, until, timeZone }: {
	readonly series: readonly IUsageSeriesPoint[];
	readonly granularity: UsageGranularity;
	readonly until: number | null;
	readonly timeZone: string;
}) {
	const [metric, setMetric] = useState<Metric>('total');
	const [hovered, setHovered] = useState<number | null>(null);
	// 固定住的桶按起始时刻记，不按下标：换范围后同一个下标已经是另一天，时间戳对不上就自动取消。
	const [pinned, setPinned] = useState<number | null>(null);
	const [tabStop, setTabStop] = useState(0);
	const [chartWidth, setChartWidth] = useState(0);
	const pointerType = useRef<string | null>(null);
	const chartRef = useRef<HTMLDivElement>(null);
	const barRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const count = series.length;
	const metricInfo = METRICS.find(item => item.key === metric)!;

	const values = useMemo(() => series.map(point => pointSegments(point, metric).reduce((sum, segment) => sum + segmentValue(point, segment.key), 0)), [series, metric]);
	const max = useMemo(() => niceMax(Math.max(0, ...values)), [values]);
	const ticks = max === 0 ? [0] : max < 4 ? Array.from({ length: max + 1 }, (_, i) => i / max) : TICKS;
	const bars = useMemo<IBar[]>(() => series.map((point, index) => {
		const value = values[index]!;
		const segments = pointSegments(point, metric).map(segment => ({ ...segment, value: segmentValue(point, segment.key) }));
		const rate = hitRate(point);
		const inputLabel = usageValue(point.inputTokens, point.inputReports, point.requests);
		const cachedLabel = usageValue(point.cachedTokens, point.cachedReports, point.requests);
		const outputLabel = usageValue(point.outputTokens, point.outputReports, point.requests);
		const range = bucketRangeLabel(point.start, point.end, granularity, timeZone);
		return {
			start: point.start, end: point.end, value,
			height: max > 0 ? value / max * 100 : 0,
			segments: segments.map(segment => ({
				...segment, height: value > 0 ? segment.value / value * 100 : 0,
				labelValue: segment.key === 'input' ? inputLabel : segment.key === 'output' ? outputLabel : formatMetric(segment.value, metricInfo.unit),
			})),
			range,
			weekday: granularity === 'day' || granularity === 'hour' ? weekdayNameOf(point.start, timeZone) : null,
			rate,
			inputLabel, valueLabel: pointMetricLabel(point, metric, value), requests: point.requests, failedRequests: point.failedRequests,
			label: [range, `成功请求 ${point.requests} 次`, `失败 ${point.failedRequests} 次`, inputLabel && `输入 ${inputLabel}`,
				cachedLabel && `缓存命中 ${cachedLabel}`, outputLabel && `输出 ${outputLabel}`, rate !== null && `缓存命中率 ${formatPercent(rate)}`].filter(Boolean).join(' · '),
		};
	}), [series, values, max, metric, metricInfo.unit, granularity, timeZone]);

	const hasData = count > 0 && (max > 0 || metric !== 'requests' && bars.some(bar => bar.segments.length > 0));
	const legend = SEGMENTS[metric].filter(segment => bars.some(bar => bar.segments.some(item => item.key === segment.key)));
	useLayoutEffect(() => {
		const element = chartRef.current;
		if (!element) return;
		setChartWidth(element.clientWidth);
		if (typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(() => setChartWidth(element.clientWidth));
		observer.observe(element);
		return () => observer.disconnect();
	}, [hasData]);

	useEffect(() => {
		if (pinned !== null && !bars.some(bar => bar.start === pinned)) setPinned(null);
	}, [bars, pinned]);
	useEffect(() => {
		if (tabStop >= count) setTabStop(0);
	}, [tabStop, count]);
	useEffect(() => {
		if (pinned === null) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			setPinned(null);
			setHovered(null);
		};
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && chartRef.current && !chartRef.current.contains(event.target)) {
				setPinned(null);
				setHovered(null);
			}
		};
		document.addEventListener('keydown', onKeyDown);
		document.addEventListener('pointerdown', onPointerDown);
		return () => {
			document.removeEventListener('keydown', onKeyDown);
			document.removeEventListener('pointerdown', onPointerDown);
		};
	}, [pinned]);

	const register = useCallback((index: number, element: HTMLButtonElement | null) => { barRefs.current[index] = element; }, []);
	const onPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => { pointerType.current = event.pointerType; }, []);
	const onPointerEnter = useCallback((index: number, event: ReactPointerEvent<HTMLButtonElement>) => { if (event.pointerType === 'mouse') setHovered(index); }, []);
	const onPointerLeave = useCallback((index: number) => { setHovered(current => current === index ? null : current); }, []);
	const onBlur = useCallback((index: number) => { setHovered(current => current === index ? null : current); }, []);
	const onFocus = useCallback((index: number) => {
		setTabStop(index);
		// 触屏点按后浏览器会给按钮焦点，这时不该再弹一层悬停提示。
		if (pointerType.current === 'touch' || pointerType.current === 'pen') {
			pointerType.current = null;
			return;
		}
		setHovered(index);
	}, []);
	const onClick = useCallback((start: number) => { setPinned(current => current === start ? null : start); }, []);
	const onKeyDown = useCallback((index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
		if (event.key === 'Escape') {
			setPinned(null);
			setHovered(null);
			return;
		}
		let next: number | undefined;
		if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = Math.min(count - 1, index + 1);
		else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = Math.max(0, index - 1);
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = count - 1;
		if (next === undefined) return;
		event.preventDefault();
		if (next === index) return;
		setTabStop(next);
		barRefs.current[next]?.focus();
	}, [count]);

	const pinnedIndex = pinned === null ? -1 : bars.findIndex(bar => bar.start === pinned);
	const active = hovered !== null && hovered < count ? hovered : pinnedIndex >= 0 ? pinnedIndex : null;
	const activeBar = active === null ? undefined : bars[active];
	const showInputTotal = activeBar?.inputLabel && metric !== 'input' && !activeBar.segments.some(segment => segment.key === 'input');
	const pendingFrom = until ?? Date.now();
	const pendingLast = count > 0 && bars[count - 1]!.end > pendingFrom;
	const gap = count > 80 ? 0 : chartWidth === 0 ? 2 : Math.min(8, Math.max(2, Math.floor(chartWidth / count * 0.25)));
	const stop = Math.min(tabStop, Math.max(0, count - 1));
	const xLabels = useMemo(() => {
		if (count === 0) return [];
		const hour = granularity === 'hour';
		// 小时标签带日期时更长：窄图只写钟点，标签个数按可用宽度算，免得相邻标签叠在一起。
		const clockOnly = hour && chartWidth > 0 && chartWidth < 420;
		const labelWidth = hour ? (clockOnly ? 32 : 66) : 34;
		const labelCount = hour
			? Math.max(2, Math.min(7, Math.floor((chartWidth || 480) / (labelWidth + 12))))
			: chartWidth > 0 && chartWidth < 420 ? 4 : 7;
		const indices = count <= labelCount ? bars.map((_, index) => index) : Array.from({ length: labelCount }, (_, i) => Math.round(i * (count - 1) / (labelCount - 1)));
		return indices.map(index => ({ index, text: clockOnly ? bucketClock(bars[index]!.start, timeZone) : bucketLabel(bars[index]!.start, granularity, timeZone) }));
	}, [bars, count, chartWidth, granularity, timeZone]);
	const tooltipWidth = granularity === 'hour' ? HOUR_TOOLTIP_WIDTH : TOOLTIP_WIDTH;
	const tooltipLeft = (() => {
		if (active === null || chartWidth === 0) return 0;
		const center = (active + 0.5) / count * chartWidth;
		const column = chartWidth / count;
		// 提示框放在柱子有更多地方的一侧，再收进绘图区里，不盖住页面外沿。
		const beside = center < chartWidth / 2 ? center + column / 2 + 10 : center - column / 2 - 10 - tooltipWidth;
		return Math.max(0, Math.min(chartWidth - tooltipWidth, beside));
	})();
	const subtitle = count === 0 ? '' : `按${GRANULARITY_LABEL[granularity]} · ${bucketLabel(bars[0]!.start, granularity, timeZone)}${count > 1 ? ` – ${bucketLabel(bars[count - 1]!.start, granularity, timeZone)}` : ''}`;

	return (
		<section className="@container min-w-0 overflow-x-clip rounded-xl border border-line bg-raised p-4 shadow-xs">
			<div className="flex flex-wrap items-start justify-between gap-2 @max-[40rem]:flex-col">
				<div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
					<h2 className="font-semibold">用量趋势</h2>
					<span className="text-xs text-usage-aux">{subtitle}</span>
				</div>
				{/* 等宽但按最宽的标签定宽：按钮用 flex-1 平分时内容区只有 36px，「总 Token」加粗后放不下，会贴左并向右溢出白底。 */}
				<div role="group" aria-label="趋势指标" className="grid grid-flow-col auto-cols-fr rounded-[9px] bg-usage-fill p-[3px] @max-[40rem]:w-full">
					{METRICS.map(item => (
						<button
							key={item.key}
							type="button"
							aria-pressed={metric === item.key}
							onClick={() => setMetric(item.key)}
							className={clsx(
								'h-9 min-w-0 whitespace-nowrap rounded-[7px] px-3 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none @max-[40rem]:px-1',
								metric === item.key ? 'bg-raised font-semibold text-usage-pick shadow-xs' : 'text-usage-aux hover:text-fg-2',
							)}
						>
							{item.label}
						</button>
					))}
				</div>
			</div>

			{!hasData ? (
				<div className="mt-4 flex h-56 items-center justify-center rounded-lg border border-dashed border-line bg-pane text-[13px] text-fg-3">
					{count === 0 ? '这段时间没有用量数据' : `这段时间没有${metricInfo.label}数据`}
				</div>
			) : (
				<>
					<div className="mt-3.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-usage-aux">
						{legend.map(segment => (
							<span key={segment.key} className="flex items-center gap-1.5">
								<span aria-hidden className="size-[9px] shrink-0 rounded-[3px]" style={{ backgroundColor: segment.color }} />
								{segment.label}
							</span>
						))}
					</div>
					<div className="mt-3.5 flex gap-2">
						<div className="relative h-[12.5rem] w-10 shrink-0 @max-[40rem]:h-[10.5rem]" aria-hidden>
							{ticks.map(fraction => (
								<span key={fraction} style={{ bottom: `${fraction * 100}%` }} className="absolute right-2 translate-y-1/2 text-[11px] tabular-nums text-usage-aux">
									{metricInfo.unit === 'token' ? formatUsageTokens(Math.max(0, Math.round(max * fraction))) : Math.max(0, Math.round(max * fraction))}
								</span>
							))}
						</div>
						<div className="min-w-0 flex-1">
							<div className="relative h-[12.5rem] @max-[40rem]:h-[10.5rem]">
								<div className="pointer-events-none absolute inset-0" aria-hidden>
									{ticks.map(fraction => (
										<div key={fraction} style={{ bottom: `${fraction * 100}%` }} className={clsx('absolute inset-x-0 border-t', fraction === 0 ? 'border-line-strong' : 'border-dashed border-usage-grid')} />
									))}
								</div>
								<div
									ref={chartRef}
									role="group"
									aria-label={`用量趋势，按${GRANULARITY_LABEL[granularity]}统计`}
									className="absolute inset-0 grid items-end"
									style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`, columnGap: gap }}
								>
									{bars.map((bar, index) => (
										<Bar
											key={bar.start}
											index={index}
											bar={bar}
											active={active === index}
											pinned={pinnedIndex === index}
											tabStop={stop === index}
											pending={bar.end > pendingFrom}
											register={register}
											onPointerDown={onPointerDown}
											onPointerEnter={onPointerEnter}
											onPointerLeave={onPointerLeave}
											onFocus={onFocus}
											onBlur={onBlur}
											onClick={onClick}
											onKeyDown={onKeyDown}
										/>
									))}
								</div>
								{activeBar && active !== null && (
									<div role="tooltip" className={clsx('pointer-events-none absolute top-2 z-10 max-w-full rounded-[11px] border border-line bg-raised p-3 text-xs shadow-lg', granularity === 'hour' ? 'w-72' : 'w-52')} style={{ left: tooltipLeft }}>
										<div className="flex items-center justify-between gap-2">
											<span className="flex min-w-0 items-center gap-1.5">
												<span className="min-w-0 break-words font-semibold text-fg">{activeBar.range}</span>
												{activeBar.end > pendingFrom && <span className="shrink-0 rounded bg-accent-soft px-1 py-0.5 text-[10px] leading-none text-accent">进行中</span>}
											</span>
											{activeBar.weekday && <span className="shrink-0 text-[11px] text-usage-aux">{activeBar.weekday}</span>}
										</div>
										{activeBar.valueLabel && (
											<div className="mt-2 flex items-baseline justify-between gap-3">
												<span className="text-usage-aux">{metricInfo.label}</span>
												<strong className="text-[15px] font-semibold tabular-nums text-fg">{activeBar.valueLabel}</strong>
											</div>
										)}
										{activeBar.segments.length > 1 && (
											<div className="mt-1.5 space-y-1">
												{activeBar.segments.map(segment => (
													<div key={segment.key} className="flex items-center justify-between gap-3">
														<span className="flex min-w-0 items-center gap-1.5 text-fg-2">
															<span aria-hidden className="size-[9px] shrink-0 rounded-[3px]" style={{ backgroundColor: segment.color }} />
															<span className="truncate">{segment.label}</span>
														</span>
														<span className="shrink-0 tabular-nums text-fg">{segment.labelValue}</span>
													</div>
												))}
											</div>
										)}
										<div className="mt-2 space-y-0.5 border-t border-line pt-1.5 text-[11px] text-usage-aux">
											{(showInputTotal || activeBar.rate !== null) && <div className="flex justify-between gap-3">
												{showInputTotal && <span>输入 {activeBar.inputLabel}</span>}{activeBar.rate !== null && <span>命中率 {formatPercent(activeBar.rate)}</span>}
											</div>}
											<div className="flex justify-between gap-3"><span>成功 {activeBar.requests.toLocaleString()} 次</span><span>失败 {activeBar.failedRequests.toLocaleString()} 次</span></div>
										</div>
									</div>
								)}
							</div>
							<div className="relative mt-1.5 h-4 text-[11px] tabular-nums text-usage-aux" aria-hidden>
								{xLabels.map(({ index, text }) => {
									const last = index === count - 1;
									const pending = last && pendingLast;
									return (
										<span
											key={bars[index]!.start}
											className={clsx('absolute top-0 whitespace-nowrap', pending && 'font-medium text-usage-pick')}
											style={count === 1 ? { left: '50%', transform: 'translateX(-50%)' } : index === 0 ? { left: 0 } : last ? { right: 0 } : { left: `${(index + 0.5) / count * 100}%`, transform: 'translateX(-50%)' }}
										>
											{pending ? PENDING_LABEL[granularity] : text}
										</span>
									);
								})}
							</div>
						</div>
					</div>
				</>
			)}
		</section>
	);
});
