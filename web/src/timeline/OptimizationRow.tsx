import type { IRequestActivity } from '../../../src/runs/requestDiagnostics.ts';
import { RunDiagnostics, useRequestStatus, withRetryAfterHint } from './RunDiagnostics.tsx';
import clsx from 'clsx';
import { ChevronRight, LoaderCircle } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { IOptimization, IOptimizationRequestRecord } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { elapsedText, formatTokens, fullTime, shortTime } from '../lib/format.ts';
import { REASONING_LABELS } from '../members/aiForm.ts';
import { PlanItems, planProgress } from '../overview/PlanItems.tsx';
import { CopyButton, CopyCorner } from '../ui/CopyButton.tsx';
import { TextButton } from '../ui/TextButton.tsx';
import { StreamThinking, ThinkingStep } from './ProcessBlock.tsx';
import { liveOptimizationBlocks, proposalOps, opsText, type CompactionCard, type Row } from './rows.ts';
import { StickyLevel, useStickyHeader } from './sticky.tsx';
import { countsText, MemoryOperations, missingUsage, reportedUsage, usageCoverage } from './TimelineRows.tsx';
import { Pre, StepDetails, StepLine } from './ToolCard.tsx';

type OptimizationRowData = Extract<Row, { kind: 'optimization' }>;

/** 出错的压缩记录上的重试：problem 是现在不能手动压缩的原因，run 手动压缩一次。 */
export interface IRecordRetry {
	readonly problem: string | null;
	readonly run: () => Promise<unknown>;
}

const RETRY_MODE: Record<NonNullable<IOptimizationRequestRecord['retryMode']>, string> = {
	full: '重问时带回了原方案和纠正提示。',
	feedback_only: '重问时只追加纠正提示，未带回原方案。',
	context_only: '重问时只要求摘要或删除，未带回原方案，禁止修改长期记忆。',
};

const MODEL_SOURCE = { conversation: '跟随对话模型', global: '跟随全局设置', custom: '单独指定' };

const TRIGGER: Readonly<Record<IOptimization['trigger'], string>> = {
	before_request: '运行中发送请求前，输入已达上下文的七成',
	after_run: '运行结束时，输入已达上下文的七成',
	manual: '手动压缩',
	idle: '缓存过期前整理：停止运行满 K 分钟，输入已达阈值',
};

/**
 * 压缩记录：一次压缩（一轮）的经过和结果，单独一项。标题写结果、时间、整理前后的估算和用时；
 * 展开看时机和用量、每次请求的思考和输出、不合规的地方、重试，最后是这次压缩生效的卡片。
 * 出错的收起时也只有标题一行，原因在展开后的最后、悬停标题也能看到。retry 是最新一条出错时的重试：
 * 都是文字链接：收起时紧跟在标题后面，展开时跟在最后的原因后面。
 */
export function OptimizationRow({ row, memberId, open, onToggle, openedThinking, retry }: {
	row: OptimizationRowData;
	memberId: string;
	open: boolean;
	onToggle: () => void;
	openedThinking: Set<number>;
	retry?: IRecordRetry;
}) {
	const { runId, compactionModel, status, error, startedAt, endedAt, estimate, requests, trigger, schedule, stopReason, fallbackReason, lowReduction, appliedRequestId, retryAfterAt } = row.entry.optimization;
	const displayedError = withRetryAfterHint(error, retryAfterAt);
	const label = status === 'completed' ? stopReason ? '仍需压缩' : '整理完成' : status === 'failed' ? '整理失败' : '整理已停止';
	const autoRetries = requests.reduce((sum, request) => sum + (request.automaticRetries ?? 0), 0);
	const amounts = optimizationUsage(requests);
	const details = [
		autoRetries > 0 && `自动重试 ${autoRetries} 次`,
		shortTime(endedAt),
		estimate.after !== null && `约 ${formatTokens(estimate.before)} → ${formatTokens(estimate.after)}`,
		`用时 ${elapsedText(endedAt - startedAt)}`,
	].filter(Boolean).join(' · ');
	const title = (
		<span title={status !== 'completed' && displayedError ? `${fullTime(endedAt)}\n${displayedError}` : fullTime(endedAt)} className="min-w-0 truncate">
			<span className={status === 'failed' ? 'text-danger' : status === 'completed' ? 'text-fg-2' : 'text-fg-3'}>{label}</span>
			{status === 'completed' && (appliedRequestId === undefined ? requests.at(-1) : requests.find(r => r.requestId === appliedRequestId))?.memorySkipped && (
				<span className="text-warning">，记忆修改已跳过</span>
			)}
			<span className="ml-2">{details}</span>
		</span>
	);
	return (
		<Frame open={open} onToggle={onToggle} title={title} trailing={retry && <Retry retry={retry} />}
			collapsedNote={retryAfterAt !== undefined && <div className="break-words pl-4 text-xs text-danger">
				{displayedError}
			</div>}>
			<div className="py-0.5 text-xs text-fg-3">{[TRIGGER[trigger], `${amounts.endedRequests} 次请求`, reportedUsage(amounts)].filter(Boolean).join(' · ')}</div>
			{missingUsage(amounts) && <div className="py-0.5 text-xs text-fg-3">{usageCoverage(amounts)}</div>}
			{compactionModel && (
				<div className="break-words py-0.5 text-xs text-fg-3">
					压缩模型 · {compactionModel.provider} / {compactionModel.model} · 思考：{compactionModel.reasoning ? REASONING_LABELS[compactionModel.reasoning] ?? compactionModel.reasoning : '不指定'} · {MODEL_SOURCE[compactionModel.source]}
				</div>
			)}
			{stopReason && <div className="py-0.5 text-xs text-warning">{stopReason}</div>}
			{schedule?.until && <div className="py-0.5 text-xs text-warning">已进入 7 分钟冷却期，至 {fullTime(schedule.until)} 暂停自动整理{schedule.blocksReplies && '和自动运行'}。</div>}
			{lowReduction && <div className="py-0.5 text-xs text-warning">采用的方案预计减少约 {lowReduction.freedPercent}%，整理后约占窗口的 {lowReduction.afterPercent}%。</div>}
			{fallbackReason && <div className="py-0.5 text-xs text-warning">{fallbackReason}</div>}
			{requests.length === 1
				? <RequestSteps request={requests[0]!} problems={problemsKind(row.entry.optimization, 0)} openedThinking={openedThinking} />
				: requests.map((request, index) => (
					<div key={request.requestId}>
						<div className="py-0.5 text-xs text-fg-3">第 {index + 1} 次请求{request.requestId === appliedRequestId && ' · 已采用'}</div>
						<div className="pl-4"><RequestSteps request={request} problems={problemsKind(row.entry.optimization, index)} openedThinking={openedThinking} /></div>
					</div>
				))}
			{status !== 'completed' && displayedError && (
				<div className="group/copy flex items-baseline gap-1 py-0.5 text-xs text-danger">
					<span className="min-w-0 whitespace-pre-wrap break-words">{displayedError}</span>
					<CopyButton text={displayedError} />
					{retry && <Retry retry={retry} />}
				</div>
			)}
			{runId === undefined && requests.length > 0 && <div className="py-0.5 text-xs text-fg-3">旧版无尝试明细</div>}
			{runId !== undefined && requests.length > 0 && (autoRetries > 0 || status !== 'completed' || requests.some(request => request.error || request.retries.length)) && (
				<RunDiagnostics memberId={memberId} runId={runId} kind="optimization" requestIds={requests.flatMap(request => [request.requestId, ...request.formatFallbackRequestIds ?? []])} />
			)}
			{row.cards.map(card => <CardStep key={card.itemId} card={card} />)}
		</Frame>
	);
}

/** 重试的文字链接：现在不能手动压缩时变灰，悬停写原因；点了报错时旁边写出来。 */
function Retry({ retry }: { retry: IRecordRetry }) {
	const [error, setError] = useState<string>();
	const click = () => {
		setError(undefined);
		retry.run().catch(caught => setError(errorMessage(caught)));
	};
	return (
		<>
			{/* 收起时链接在标题行里：点它不展开，变灰时也一样。 */}
			<span className="contents" onClick={event => event.stopPropagation()}>
				<TextButton problem={retry.problem ?? undefined} onClick={click} className="text-xs">重试</TextButton>
			</span>
			{error && <span title={error} className="min-w-0 truncate text-xs text-danger">重试失败：{error}</span>}
		</>
	);
}

/**
 * 进行中的压缩：转圈，第二次请求时写出来；展开看这一轮里已完成的请求（思考、输出方案、不合规的地方）和正在生成的思考。
 * 已完成的请求来自运行时推来的活动，整轮结束前就有；正在进行的那一次只有流式思考。
 */
export function LiveOptimizationRow({ request, activity, requests, memberId, streamRequestId, open, onToggle, openedThinking }: {
	request: 1 | 2 | null;
	activity?: IRequestActivity;
	/** 这一轮里已经完成的请求，按先后；正在进行的那一次不在里面。 */
	requests: readonly IOptimizationRequestRecord[];
	memberId: string;
	/** 正在生成思考的压缩请求；还没收到思考时是 undefined。 */
	streamRequestId: number | undefined;
	open: boolean;
	onToggle: () => void;
	openedThinking: Set<number>;
}) {
	const status = useRequestStatus(activity);
	const title = (
		<span className="flex min-w-0 items-center gap-1 text-accent">
			<LoaderCircle size={12} className="shrink-0 animate-spin" />
			{/* 展开时每一块自己写着「第 N 次请求」，标题栏不再重复；收起时只有标题栏，写上正在第几次。 */}
			<span className="truncate" title={status}>整理中{!open && request === 2 && ' · 第 2 次请求'}{status && ` · ${status}`}</span>
		</span>
	);
	const blocks = liveOptimizationBlocks(request, requests, streamRequestId);
	// 这一轮不止一次请求时按「第 N 次请求」分开写并缩进，和结束后的记录一样。
	const titled = request === 2 || blocks.length > 1;
	return (
		<Frame open={open} onToggle={onToggle} title={title}>
			{blocks.map(block => (
				<RequestBlock key={block.done?.requestId ?? `stream:${block.streamRequestId}`} number={block.number} titled={titled}>
					{block.done
						? <RequestSteps request={block.done} problems={block.rejected ? 'rejected' : 'pending'} openedThinking={openedThinking} />
						: <StreamThinking memberId={memberId} requestId={block.streamRequestId} opened={openedThinking} />}
				</RequestBlock>
			))}
		</Frame>
	);
}

/** 一次请求的一块：只有一次请求时不写标题，有多次时写「第 N 次请求」并缩进。 */
function RequestBlock({ number, titled, children }: { number: number; titled: boolean; children: ReactNode }) {
	return (
		<div>
			{titled && <div className="py-0.5 text-xs text-fg-3">第 {number} 次请求</div>}
			<div className={titled ? 'pl-4' : undefined}>{children}</div>
		</div>
	);
}

/**
 * 记录的外框和标题行：展开时标题停在时间线顶部，里面展开的一步停在它下面。trailing 是收起时紧跟在标题后面的东西；
 * 整行点了都展开收起，trailing 里的按钮自己拦住点击。
 */
function Frame({ open, onToggle, title, trailing, collapsedNote, children }: { open: boolean; onToggle: () => void; title: ReactNode; trailing?: ReactNode; collapsedNote?: ReactNode; children: ReactNode }) {
	const sticky = useStickyHeader<HTMLDivElement>(open, onToggle);
	return (
		<div className="rounded-lg border border-dashed border-line-strong px-3 py-1.5">
			<div ref={sticky.ref} style={sticky.style} onClick={sticky.toggle} className={clsx('group/frame flex cursor-pointer items-center gap-2', sticky.className)}>
				<button
					type="button"
					aria-expanded={open}
					className="flex min-w-0 items-center gap-1 py-0.5 text-left text-xs text-fg-3 group-hover/frame:text-fg-2"
				>
					<ChevronRight size={13} className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
					{title}
				</button>
				{!open && trailing}
			</div>
			{open ? <div className="pl-4"><StickyLevel>{children}</StickyLevel></div> : collapsedNote}
		</div>
	);
}

/** 不合规的地方怎么写：有下一次请求的，整份没执行；最后一次的，完成时是跳过的，出错时是没有能用的；进行中还不知道结果。 */
type ProblemsKind = 'rejected' | 'skipped' | 'failed' | 'pending';

function problemsKind(optimization: IOptimization, index: number): ProblemsKind {
	const applied = optimization.appliedRequestId ?? optimization.requests.at(-1)?.requestId;
	if (optimization.requests[index]?.requestId !== applied) return 'rejected';
	return optimization.status === 'completed' ? 'skipped' : 'failed';
}

/** 一次请求的经过：思考、输出、不合规的地方，自动重试过的写一行原因。没有可显示的思考时不写思考。 */
function RequestSteps({ request, problems, openedThinking }: { request: IOptimizationRequestRecord; problems: ProblemsKind; openedThinking: Set<number> }) {
	const count = request.problemCount ?? request.problems.length;
	const problemLabel = {
		rejected: <span className="text-danger">{count} 处不合规，整份方案均未执行</span>,
		skipped: <span className="text-warning">{count} 处不合规，{request.memorySkipped ? '已执行可用压缩操作，记忆修改整组跳过' : '仅执行可用操作'}</span>,
		failed: <span className="text-danger">{count} 处不合规，未执行</span>,
		pending: <span className="text-warning">{count} 处不合规</span>,
	}[problems];
	return (
		<>
			{request.reasoning && <ThinkingStep text={request.reasoning} contextState="visible" requestId={request.requestId} opened={openedThinking} />}
			{request.output !== null && <OutputStep output={request.output} />}
			{request.retryReason && <div className="py-0.5 pl-[18px] text-xs text-warning">{request.retryReason}</div>}
			{request.error && <div className="break-words py-0.5 pl-[18px] text-xs text-danger">{request.error}</div>}
			{count > 0 && (
				<>
					<div className="break-words py-0.5 pl-[18px] text-xs text-fg-2">{request.problems[0]}</div>
					<Expandable label={problemLabel}>
						{request.problems.length > 1 ? <ul className="space-y-0.5 break-words text-fg-2">{request.problems.slice(1).map((problem, index) => <li key={index} className="whitespace-pre-wrap break-words">{problem}</li>)}</ul> : undefined}
					</Expandable>
				</>
			)}
			{request.retryMode && <div className="py-0.5 pl-[18px] text-xs text-fg-3">{RETRY_MODE[request.retryMode]}</div>}
			{request.retries.length > 0 && <div className="py-0.5 pl-[18px] text-xs text-fg-3">{request.formatFallbackRequestIds?.length ? '已改用 JSON 对象格式重新请求' : `旧记录记载 ${request.retries.length} 次重试`}</div>}
		</>
	);
}

/** 输出：认得出方案时按操作的种类数，展开看格式化的原文；解析不了时展开看原文。 */
/** 输出的正文：解析和格式化放在这里，Expandable 收起时不挂载它，点开时才算。 */
function OutputBody({ output }: { output: string }) {
	const ops = proposalOps(output);
	return <Pre>{ops ? prettyJson(JSON.parse(output)) : output}</Pre>;
}

function OutputStep({ output }: { output: string }) {
	// 标签要数出操作的种类，得解析一次；同一份输出不每次重画都解析。
	const label = useMemo(() => {
		if (!output) return '输出为空';
		const ops = proposalOps(output);
		return ops ? `输出方案：${opsText(ops)}` : '输出（无法解析）';
	}, [output]);
	// 输出为空时没有正文可展开：给 undefined，不给空字符串——Expandable 按 children 是否为空判断能不能展开。
	return <Expandable label={label}>{output ? <OutputBody output={output} /> : undefined}</Expandable>;
}

/** 这次压缩生效的卡片：更新了记忆、摘要、删掉了内容、放回了计划。 */
function CardStep({ card }: { card: CompactionCard }) {
	const gray = (text: string) => text && <span className="text-fg-3"> · {text}</span>;
	switch (card.kind) {
		case 'memory_change':
			return (
				<Expandable label={<>已更新记忆{gray(`${card.change.operations.length} 处 · 当前 ${card.change.length} 字`)}</>}>
					<MemoryOperations entry={card} />
				</Expandable>
			);
		case 'summary': {
			const counts = countsText(card.summary.counts);
			return (
				<Expandable label={<>摘要{gray(counts && `替代：${counts}`)}</>} contextState={card.contextState}>
					<CopyCorner text={card.summary.text} buttonClassName="bg-page"><div className="whitespace-pre-wrap break-words pr-6 text-fg-2">{card.summary.text}</div></CopyCorner>
				</Expandable>
			);
		}
		case 'pruning': {
			const counts = countsText(card.pruning.counts);
			return <Expandable label={<>已删除内容{gray(counts && `删除：${counts}`)}</>} />;
		}
		case 'plan':
			return (
				<Expandable label={<>已放回计划{gray(planProgress(card.plan.items))}</>} contextState={card.contextState}>
					<PlanItems items={card.plan.items} wrap />
				</Expandable>
			);
	}
}

/** 记录里的一步：一行，有内容时点开看；没有内容时不能展开。 */
function Expandable({ label, contextState, children }: { label: ReactNode; contextState?: CompactionCard['contextState']; children?: ReactNode }) {
	const [open, setOpen] = useState(false);
	return (
		<div>
			<StepLine open={open} onToggle={children ? () => setOpen(value => !value) : undefined} contextState={contextState}>{label}</StepLine>
			{open && children && <StepDetails>{children}</StepDetails>}
		</div>
	);
}

/** 整理重问与格式降级各算一次逻辑请求。 */
function optimizationUsage(requests: readonly IOptimizationRequestRecord[]) {
	const values = requests.flatMap(request => [request, ...request.formatFallbackUsage ?? []]);
	const amounts = (field: 'inputTokens' | 'cachedTokens' | 'outputTokens') => values.flatMap(request => request[field] ?? []);
	const input = amounts('inputTokens');
	const cached = amounts('cachedTokens');
	const output = amounts('outputTokens');
	const sum = (tokens: readonly number[]) => tokens.reduce((total, value) => total + value, 0);
	const endedRequests = requests.length + requests.reduce((total, request) => total + (request.formatFallbackRequestIds?.length ?? 0), 0);
	return { endedRequests, inputTokens: sum(input), cachedTokens: sum(cached), outputTokens: sum(output),
		inputReports: input.length, cachedReports: cached.length, outputReports: output.length };
}

/** 格式化的 JSON：缩进两格，只有数字、文字的数组（比如编号）写在一行。 */
function prettyJson(value: unknown, indent = ''): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value);
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		if (value.length === 0) return '[]';
		if (value.every(item => item === null || typeof item !== 'object')) return `[${value.map(item => JSON.stringify(item)).join(', ')}]`;
		return `[\n${value.map(item => inner + prettyJson(item, inner)).join(',\n')}\n${indent}]`;
	}
	const entries = Object.entries(value);
	if (entries.length === 0) return '{}';
	return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${prettyJson(item, inner)}`).join(',\n')}\n${indent}}`;
}
