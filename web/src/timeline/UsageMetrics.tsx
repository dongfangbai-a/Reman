import { ArrowDownToLine, ArrowUpFromLine, DatabaseArrowDown, RotateCw, Target, Timer } from 'lucide-react';
import type { IRunStats } from '../api/types.ts';
import { retryCountText, usageDetails, type OptimizationAmount, type UsageMetric } from './runPresentation.ts';

const icons = {
	input: ArrowDownToLine, cache: Target, output: ArrowUpFromLine, retry: RotateCw, duration: Timer,
	cacheWrite: DatabaseArrowDown, cacheWrite30m: DatabaseArrowDown, cacheWrite12h: DatabaseArrowDown,
};

/** 图标和数字不拆行。运行中的扫光用透明文字裁切，SVG 单独指定颜色。 */
export function Metric({ kind, text, title, shimmer }: { kind: UsageMetric['kind'] | 'retry'; text: string; title: string; shimmer?: boolean }) {
	const Icon = kind === 'speed' ? undefined : icons[kind];
	return (
		<span title={title} className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
			{Icon && <Icon size={13} aria-hidden className={shimmer ? 'text-fg-3' : undefined} />}
			<span aria-hidden>{text}</span><span className="sr-only">{title}</span>
		</span>
	);
}

export function RetryCount({ count, shimmer }: { count: number; shimmer?: boolean }) {
	return count > 0 && <Metric kind="retry" text={String(count)} title={retryCountText(count)} shimmer={shimmer} />;
}

export function UsageMetrics({ metrics, shimmer }: { metrics: readonly UsageMetric[]; shimmer?: boolean }) {
	return <span className="inline-flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
		{metrics.map(metric => <Metric key={metric.kind} {...metric} shimmer={shimmer} />)}
	</span>;
}

export function UsageDetails({ run }: { run: IRunStats }) {
	const { amounts, extra } = usageDetails(run);
	return <div className="flex flex-col gap-1">
		{amounts.length > 0 && <UsageMetrics metrics={amounts} />}
		{extra.length > 0 && <UsageMetrics metrics={extra} />}
	</div>;
}

/** 整理用量保留精确数值和预计、思考注释；缺报、异常等仍用文字。 */
export function OptimizationAmounts({ amounts, total }: { amounts: readonly OptimizationAmount[]; total?: boolean }) {
	return amounts.map(({ kind, text, note }) => (
		<span key={kind ?? text} className="inline-flex flex-wrap items-center">
			{kind ? <Metric kind={kind} text={text} title={`${kind === 'input' ? '输入' : '输出'}${total ? '合计' : ''} ${text} tokens`} /> : text}
			{note && <span className="text-fg-3">（{note}）</span>}
		</span>
	));
}
