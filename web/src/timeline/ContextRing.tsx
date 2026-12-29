import * as Popover from '@radix-ui/react-popover';
import clsx from 'clsx';
import { ScrollText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ContextCategory, IContextUsageInfo } from '../api/types.ts';
import { openContext } from '../workbench/tabs.ts';
import { formatTokens } from '../lib/format.ts';

/** 各部分在卡片里的名字和颜色，按上下文里的先后排。 */
const CATEGORIES: readonly { readonly key: ContextCategory; readonly label: string; readonly color: string }[] = [
	{ key: 'system', label: '系统提示词', color: 'bg-series-1' },
	{ key: 'tools', label: '工具提示词', color: 'bg-series-2' },
	{ key: 'memory', label: '记忆', color: 'bg-series-7' },
	{ key: 'incoming', label: '收到的消息', color: 'bg-series-3' },
	{ key: 'toolCalls', label: '工具调用', color: 'bg-series-4' },
	{ key: 'outputs', label: '输出和思考', color: 'bg-series-5' },
	{ key: 'summaries', label: '摘要', color: 'bg-series-6' },
];
/** 50% 起提醒；70% 起是运行时压缩的线。 */
const WARNING_RATIO = 0.5;
const DANGER_RATIO = 0.7;
const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
/** 用量很少时至少画出这么长的弧，不然看起来像空的。 */
const MIN_ARC = 0.04;
const OPEN_DELAY_MS = 150;
const CLOSE_DELAY_MS = 120;

/** 上下文用量圆环：填充的比例是已用占上下文长度的比例。悬停或点击显示各部分的用量。 */
export function ContextRing({ memberId, usage }: { memberId: string; usage: IContextUsageInfo }) {
	const [open, setOpen] = useState(false);
	const timer = useRef<number | undefined>(undefined);
	// 最近一次按下用的是哪种指针。初值不能是 'mouse'：键盘操作不触发 onPointerDown，
	// 初值是 'mouse' 的话键盘按 Enter/Space 的点击也会被下面的 onClick 拦掉，popover 打不开。
	const pointer = useRef('');
	useEffect(() => () => window.clearTimeout(timer.current), []);

	const ratio = Math.min(1, usage.usedTokens / usage.contextWindow);
	const arc = usage.usedTokens > 0 ? Math.max(ratio, MIN_ARC) : 0;
	const percent = ratio > 0 && ratio < 0.01 ? '<1%' : `${Math.round(ratio * 100)}%`;
	const summary = `${formatTokens(usage.usedTokens)} / ${formatTokens(usage.contextWindow)} · ${percent}`;
	// 鼠标靠悬停打开和关闭；触屏没有悬停，点一下打开。
	const hover = (next: boolean) => {
		window.clearTimeout(timer.current);
		timer.current = window.setTimeout(() => setOpen(next), next ? OPEN_DELAY_MS : CLOSE_DELAY_MS);
	};
	const hoverHandlers = {
		onPointerEnter: (event: { pointerType: string }) => event.pointerType === 'mouse' && hover(true),
		onPointerLeave: (event: { pointerType: string }) => event.pointerType === 'mouse' && hover(false),
	};

	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button
					type="button"
					aria-label={`上下文 ${summary}`}
					{...hoverHandlers}
					onPointerDown={event => { pointer.current = event.pointerType; }}
					// 键盘触发 click 时 detail 是 0（没有按下位置），按它认键盘，不依赖 onPointerDown。
					onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') pointer.current = 'keyboard'; }}
					onClick={event => { if (event.detail === 0) pointer.current = 'keyboard'; if (pointer.current === 'mouse') event.preventDefault(); }}
					className="inline-flex size-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:outline-2 focus-visible:outline-accent"
				>
					<svg width={16} height={16} viewBox="0 0 16 16" className="-rotate-90" aria-hidden>
						<circle cx={8} cy={8} r={RADIUS} fill="none" strokeWidth={2} className="stroke-line-strong" />
						{arc > 0 && (
							<circle
								cx={8} cy={8} r={RADIUS} fill="none" strokeWidth={2} strokeLinecap="round"
								strokeDasharray={`${arc * CIRCUMFERENCE} ${CIRCUMFERENCE}`}
								className={ratio >= DANGER_RATIO ? 'stroke-danger' : ratio >= WARNING_RATIO ? 'stroke-warning' : 'stroke-fg-2'}
							/>
						)}
					</svg>
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					side="bottom"
					align="start"
					sideOffset={6}
					// 鼠标悬停、触屏点按时不抢焦点（用户正在做别的事）；键盘打开时让焦点进内容，Tab 就能到「在工作台查看」。
					onOpenAutoFocus={event => { if (pointer.current !== 'keyboard') event.preventDefault(); }}
					{...hoverHandlers}
					className="z-50 w-60 rounded-lg border border-line bg-raised p-3 text-[13px] shadow-lg"
				>
					<div className="flex items-center justify-between gap-3">
						<span className="flex items-center gap-1 font-medium">上下文
							<button
								type="button"
								title="在工作台查看发给上游的上下文"
								aria-label="在工作台查看发给上游的上下文"
								onClick={() => { setOpen(false); openContext(memberId); }}
								className="inline-flex size-6 items-center justify-center rounded text-fg-3 outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
							>
								<ScrollText size={13} />
							</button>
						</span>
						<span className="tabular-nums text-fg-2">{summary}</span>
					</div>
					<div className="mt-2 flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-selected">
						{CATEGORIES.filter(category => usage.categories[category.key] > 0).map(category => (
							<div key={category.key} className={clsx('h-full shrink-0', category.color)} style={{ width: `${usage.categories[category.key] / usage.contextWindow * 100}%` }} />
						))}
					</div>
					<div className="mt-2 text-xs text-fg-3 tabular-nums">预计占用 {usage.usedTokens.toLocaleString()} Token · 下方按估算分摊</div>
					<div className="mt-2.5 space-y-1">
						{CATEGORIES.map(category => (
							<div key={category.key} className="flex items-center gap-2">
								<span className={clsx('size-2 shrink-0 rounded-full', category.color)} />
								<span className="flex-1 text-fg-2">{category.label}</span>
								<span className="tabular-nums">{formatTokens(usage.categories[category.key])}</span>
							</div>
						))}
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
