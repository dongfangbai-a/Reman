import { StepText } from '../chat/activity.tsx';
import { optimizationLabel, requestStep } from '../chat/activityStep.ts';
import { DetailToggle, RunDiagnostics } from './RunDiagnostics.tsx';
import clsx from 'clsx';
import { ChevronRight, LoaderCircle } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';
import type { IMemberActivity, IOptimization, IOptimizationRequestRecord } from '../api/types.ts';
import { cacheFacts, cacheLossDetails } from '../lib/cacheUsage.ts';
import { errorMessage } from '../lib/errors.ts';
import { elapsedText, formatTokens, fullTime, shortTime } from '../lib/format.ts';
import { PlanItems, planProgress } from '../overview/PlanItems.tsx';
import { CopyCorner } from '../ui/CopyButton.tsx';
import { TextButton } from '../ui/TextButton.tsx';
import { StreamThinking, ThinkingStep } from './ProcessBlock.tsx';
import { liveOptimizationBlocks, proposalOps, opsText, type CompactionCard, type Row } from './rows.ts';
import { StickyLevel, useStickyHeader } from './sticky.tsx';
import { countsText, MemoryOperations } from './TimelineRows.tsx';
import {
	conversationUsage, currentIssueText, hasOptimizationSteps, issueLabel, numberCorrectionText, optimizationAmounts, optimizationModel,
	optimizationStageLabel, optimizationTotals, retryCountText, tokenCount,
} from './runPresentation.ts';
import { Pre, StepDetails, StepLine } from './ToolCard.tsx';
import { OptimizationAmounts, RetryCount, UsageMetrics } from './UsageMetrics.tsx';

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

/** 一轮整理：标题看结果，展开看实际用量和方案，按需查看精确占用、预算与请求诊断。 */
export function OptimizationRow({ row, memberId, open, onToggle, openedThinking, retry }: {
	row: OptimizationRowData;
	memberId: string;
	open: boolean;
	onToggle: () => void;
	openedThinking: Set<number>;
	retry?: IRecordRetry;
}) {
	const record = row.entry.optimization;
	const { status, issue, startedAt, endedAt, requests, schedule, stopReason, fallbackReason, lowReduction, appliedRequestId, retryAfterAt } = record;
	const applied = status === 'completed' ? appliedRequestId ?? requests.at(-1)?.requestId : undefined;
	const label = status === 'completed' ? stopReason ? '仍需整理' : '整理完成' : status === 'failed' ? '整理失败' : '整理已停止';
	const conversation = conversationUsage(record);
	const model = optimizationModel(record);
	const effort = record.compactionModel?.reasoning;
	const { summary, indicators, totals, retries } = optimizationTotals(requests);
	const title = (
		<span title={fullTime(endedAt)} className="flex min-w-0 flex-wrap items-baseline gap-x-3 tabular-nums">
			<span className={clsx('font-medium', status === 'failed' ? 'text-danger' : 'text-fg-2')}>{label}</span>
			{conversation.title && <span className="whitespace-nowrap text-fg-2">{conversation.title}</span>}
			<span className="inline-flex flex-wrap gap-x-1"><span>{elapsedText(endedAt - startedAt)}</span><span>· {shortTime(endedAt)}</span></span>
			{requests.find(request => request.requestId === applied)?.memorySkipped && <span className="text-warning">记忆修改已跳过</span>}
		</span>
	);
	const note = status === 'failed' && (issueLabel(issue) || retryAfterAt !== undefined) ? currentIssueText('failed', issue, !!retry && !retry.problem, retryAfterAt) : undefined;
	return (
		<Frame open={open} onToggle={onToggle} title={title} trailing={retry && <Retry retry={retry} />}>
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 py-0.5 text-xs text-fg-2 tabular-nums">
				<span>{conversation.trigger}</span>
				{model && <span className="inline-flex min-w-0 items-baseline gap-x-2">
					<span className="max-w-[min(38cqi,20rem)] truncate" title={`${model.provider} / ${model.model}`}>{model.model}</span>
					{'window' in model && <span title="整理模型窗口">{formatTokens(model.window)}</span>}
				</span>}
				{effort && <span className="[overflow-wrap:anywhere]" title="思考强度">{effort}</span>}
				{indicators.length > 0 && <UsageMetrics metrics={indicators} />}
				{retries > 0 && <span className="inline-flex text-warning"><RetryCount count={retries} /></span>}
			</div>
			{summary.length > 0 && <div className="flex flex-wrap gap-x-3 py-0.5 text-xs text-fg-2 tabular-nums">
				<OptimizationAmounts amounts={summary} total />
			</div>}
			{note && <p className="py-0.5 text-xs text-fg-2 [overflow-wrap:anywhere]">{note}</p>}
			{stopReason && <div className="py-0.5 text-xs text-warning">{stopReason}</div>}
			{schedule?.until != null && <div className="py-0.5 text-xs text-warning">冷却至 {fullTime(schedule.until)}，期间暂停自动整理{schedule.blocksReplies && '和自动运行'}。</div>}
			{lowReduction && <div className="py-0.5 text-xs text-warning">整理收益较低{conversation.comparable && `（预计减少约 ${lowReduction.freedPercent}%）`}。</div>}
			{fallbackReason && <div className="py-0.5 text-xs text-warning">{fallbackReason}</div>}
			{requests.map((request, index) => (
				<RequestSteps key={request.requestId} request={request} problems={problemsKind(record, index)} openedThinking={openedThinking}
					label={requests.length > 1 ? optimizationStageLabel(index, request, applied) : undefined} />
			))}
			<OptimizationDetails record={record} memberId={memberId} conversation={conversation} totals={totals} />
			{row.cards.map(card => <CardStep key={card.itemId} card={card} />)}
		</Frame>
	);
}

/** 在窄屏上按字段换行，不拆开预算与对应的数值。 */
function DetailLine({ label, values }: { label: string; values: (string | false | undefined)[] }) {
	const parts = values.filter(Boolean);
	return parts.length > 0 && <div className="contents">
		<dt className="text-fg-3">{label}</dt>
		<dd className="flex min-w-0 flex-wrap gap-x-3 [overflow-wrap:anywhere]">{parts.map((text, index) => <span key={index}>{text}</span>)}</dd>
	</div>;
}

/** 整理记录本身就有用量；只有存在额外诊断且用户点开后才查询服务端。 */
function OptimizationDetails({ record, memberId, conversation, totals }: {
	record: IOptimization; memberId: string;
	conversation: ReturnType<typeof conversationUsage>; totals: ReturnType<typeof optimizationTotals>['totals'];
}) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const { estimate, estimateVersion, partialTokens, compactionModel, requests, hasDiagnostics, runId } = record;
	const { before, after, comparable, timing, reason } = conversation;
	const modelListed = compactionModel && requests.some(r => r.target?.provider === compactionModel.provider && r.target.model === compactionModel.model);
	const known = (label: string, reports: number, amount: number) => reports > 0 && reports < totals.successfulRequests
		&& `已知${label} ${tokenCount(amount)}（${reports}/${totals.successfulRequests} 次）`;
	return (
		<div className="text-xs" onClick={event => event.stopPropagation()}>
			<DetailToggle open={open} controls={id} onClick={() => setOpen(value => !value)}>请求详情</DetailToggle>
			<div id={id} hidden={!open} className="space-y-2 border-l border-line py-1 pl-3 text-fg-2">
				{open && <>
					<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 tabular-nums">
						<DetailLine label="触发时机" values={[timing, reason]} />
						{before && <DetailLine label="整理前预计" values={[
							`${tokenCount(before.estimatedTokens)} / ${tokenCount(before.window)}`, `${before.provider} / ${before.model}`,
						]} />}
						{after && <DetailLine label="整理后预计" values={[
							`${tokenCount(after.estimatedTokens)} / ${tokenCount(after.window)}`, !comparable && `${after.provider} / ${after.model}`,
						]} />}
						{compactionModel && <DetailLine label="整理设置" values={[
							MODEL_SOURCE[compactionModel.source], !modelListed && `${compactionModel.provider} / ${compactionModel.model}`,
							!compactionModel.reasoning && '未指定思考强度',
						]} />}
						<DetailLine label="对话原始粗估" values={[
							`整理前 ${tokenCount(estimate.before)}`, estimate.after != null && `整理后 ${tokenCount(estimate.after)}`,
							estimateVersion != null && `v${estimateVersion}`,
						]} />
						{partialTokens != null && <DetailLine label="部分整理" values={[
							'只整理部分上下文，其余内容保留。', `首问原始粗估（含说明） ${tokenCount(partialTokens)}`,
						]} />}
						<DetailLine label="报告不全" values={[known('输入', totals.inputReports, totals.inputTokens), known('输出', totals.outputReports, totals.outputTokens)]} />
						{requests.map(({ requestId, target, inputBudgetTokens, automaticRetries, ...request }, index) => (
							<DetailLine key={requestId} label={requests.length === 1 ? '整理请求' : index === 0 ? '首次请求' : '重试请求'} values={[
								target && `${target.provider} / ${target.model}`, target && `窗口 ${tokenCount(target.window)}`,
								inputBudgetTokens != null && `装载预算 ${tokenCount(inputBudgetTokens)}`,
								requests.length > 1 && retryCountText(automaticRetries ?? 0),
								...cacheFacts(request).map(([name, value]) => `${name} ${value}`),
							]} />
						))}
					</dl>
					{hasDiagnostics && runId !== undefined && <RunDiagnostics embedded memberId={memberId} runId={runId} kind="optimization"
						requestIds={requests.flatMap(request => [request.requestId, ...request.formatFallbackRequestIds ?? []])} />}
				</>}
			</div>
		</div>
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
	activity: Pick<IMemberActivity, 'request' | 'output'>;
	/** 这一轮里已经完成的请求，按先后；正在进行的那一次不在里面。 */
	requests: readonly IOptimizationRequestRecord[];
	memberId: string;
	/** 正在生成思考的压缩请求；还没收到思考时是 undefined。 */
	streamRequestId: number | undefined;
	open: boolean;
	onToggle: () => void;
	openedThinking: Set<number>;
}) {
	const status = requestStep(activity);
	const title = (
		<span className="flex min-w-0 items-center gap-1 text-accent">
			<LoaderCircle size={12} className="shrink-0 animate-spin" />
			<span className="truncate">{optimizationLabel(request)}{status && <> · <StepText step={status} /></>}</span>
		</span>
	);
	const { summary, metrics, indicators, retries } = optimizationTotals(requests);
	const shown = open ? indicators : metrics;
	const blocks = liveOptimizationBlocks(request, requests, streamRequestId);
	const titled = request === 2 || blocks.length > 1;
	return (
		<Frame open={open} onToggle={onToggle} title={title} trailing={(shown.length > 0 || retries > 0 || open && summary.length > 0) && (
			<span className="inline-flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-fg-3 tabular-nums">
				{open && <OptimizationAmounts amounts={summary} total />}
				{shown.length > 0 && <UsageMetrics metrics={shown} />}
				<RetryCount count={retries} />
			</span>
		)}>
			{blocks.map(block => {
				const { done, streamRequestId } = block;
				if (done ? !hasOptimizationSteps(done) : streamRequestId === undefined) return null;
				return (
					<OptimizationStage key={done?.requestId ?? `stream:${streamRequestId}`} label={titled && done ? optimizationStageLabel(block.number - 1, done) : undefined}>
						{done ? <RequestSteps live request={done} problems={block.rejected ? 'rejected' : 'pending'} openedThinking={openedThinking} />
							: <StreamThinking memberId={memberId} requestId={streamRequestId} opened={openedThinking} />}
					</OptimizationStage>
				);
			})}
		</Frame>
	);
}

function OptimizationStage({ label, children }: { label?: string; children: ReactNode }) {
	if (!label) return children;
	return (
		<div>
			<div className="py-0.5 text-xs text-fg-3">{label}</div>
			<div className="pl-4">{children}</div>
		</div>
	);
}

/**
 * 记录的外框和标题行：展开时标题停在时间线顶部，里面展开的一步停在它下面。trailing 放在标题后面；
 * 整行点了都展开收起，trailing 里的按钮自己拦住点击。
 */
function Frame({ open, onToggle, title, trailing, children }: { open: boolean; onToggle: () => void; title: ReactNode; trailing?: ReactNode; children: ReactNode }) {
	const sticky = useStickyHeader<HTMLDivElement>(open, onToggle);
	return (
		<div className="@container rounded-lg border border-dashed border-line-strong px-3 py-1.5">
			<div ref={sticky.ref} style={sticky.style} onClick={sticky.toggle} className={clsx('group/frame flex cursor-pointer flex-wrap items-center gap-x-2', sticky.className)}>
				<button
					type="button"
					aria-expanded={open}
					className="flex min-w-0 items-center gap-1 py-0.5 text-left text-xs text-fg-3 group-hover/frame:text-fg-2"
				>
					<ChevronRight size={13} className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
					{title}
				</button>
				{trailing}
			</div>
			{open && <div className="pl-3"><StickyLevel>{children}</StickyLevel></div>}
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

/** 一份整理方案的思考、输出、校验和格式降级。 */
function RequestSteps({ request, problems, openedThinking, label, live }: {
	request: IOptimizationRequestRecord; problems: ProblemsKind; openedThinking: Set<number>; label?: string; live?: boolean;
}) {
	const count = request.problemCount ?? request.problems.length;
	const corrections = numberCorrectionText(request.numberCorrections);
	const amounts = optimizationAmounts(request);
	const loss = cacheLossDetails(request.cacheDiagnostic);
	const problemLabel = {
		rejected: <span className="text-danger">{count} 处不合规，整份方案均未执行</span>,
		skipped: <span className="text-warning">{count} 处不合规，{request.memorySkipped ? '已执行可用压缩操作，记忆修改整组跳过' : '仅执行可用操作'}</span>,
		failed: <span className="text-danger">{count} 处不合规，未执行</span>,
		pending: <span className="text-warning">{count} 处不合规</span>,
	}[problems];
	return (
		<>
			{(label || amounts.length > 0) && <div className="flex flex-wrap gap-x-3 py-0.5 text-xs text-fg tabular-nums @max-[21rem]:gap-x-2">
				{label && <span className="text-fg-2">{label}</span>}
				<OptimizationAmounts amounts={amounts} />
			</div>}
			{live && <div className="text-xs text-fg-3 [overflow-wrap:anywhere]">{[
				request.target?.model, ...cacheFacts(request).map(([name, value]) => `${name} ${value}`),
			].filter(Boolean).join(' · ')}</div>}
			{(loss.previous || loss.current) && (
				<div className="@container flex gap-x-1 py-0.5 text-xs text-fg-2 tabular-nums">
					<span className="shrink-0">缓存损失 ·</span>
					<div className="min-w-0 [overflow-wrap:anywhere]">
						{loss.previous}
						{loss.previous && loss.current && <span className="@max-[21rem]:hidden"> · </span>}
						{loss.current && <span className="@max-[21rem]:block">{loss.current}</span>}
					</div>
				</div>
			)}
			{loss.reason && <div className="flex gap-x-1 py-0.5 text-xs text-fg-2"><span className="shrink-0">损失原因 ·</span>{loss.reason}</div>}
			{request.reasoning && <ThinkingStep text={request.reasoning} contextState="visible" requestId={request.requestId} opened={openedThinking} />}
			{request.output !== null && <OutputStep output={request.output} />}
			{corrections && <div className="break-words py-0.5 pl-[18px] text-xs text-fg-2">{corrections}</div>}
			{request.retryReason && <div className="py-0.5 pl-[18px] text-xs text-warning">{request.retryReason}</div>}
			{count > 0 && (
				<>
					<div className="break-words py-0.5 pl-[18px] text-xs text-fg-2">{request.problems[0]}</div>
					<Expandable label={problemLabel}>
						{request.problems.length > 1 ? <ul className="space-y-0.5 break-words text-fg-2">{request.problems.slice(1).map((problem, index) => <li key={index} className="whitespace-pre-wrap break-words">{problem}</li>)}</ul> : undefined}
					</Expandable>
				</>
			)}
			{request.retryMode && <div className="py-0.5 pl-[18px] text-xs text-fg-3">{RETRY_MODE[request.retryMode]}</div>}
			{request.formatFallbackRequestIds?.length ? <div className="py-0.5 pl-[18px] text-xs text-fg-3">上游拒绝了输出格式，已改用兼容方式重新请求</div> : null}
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
