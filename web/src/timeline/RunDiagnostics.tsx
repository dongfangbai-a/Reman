import clsx from 'clsx';
import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { IRequestActivity, IRequestAttempt, IRequestDiagnostic, IRunDiagnostics } from '../../../src/runs/requestDiagnostics.ts';
import { api } from '../api/client.ts';
import { cacheFacts } from '../lib/cacheUsage.ts';
import { useCopy } from '../lib/clipboard.ts';
import { elapsedText, formatSize, fullTime, shortTime } from '../lib/format.ts';
import { TextButton } from '../ui/TextButton.tsx';
import { attemptFacts, attemptResult, issueLabel, requestStatus, retryAfterHint, tokenCount, type Fact } from './runPresentation.ts';

export function useRequestStatus(request: IRequestActivity | undefined): string | undefined {
	const [, tick] = useState(0);
	const waiting = request?.retry !== undefined;
	useEffect(() => {
		if (!waiting) return;
		const timer = window.setInterval(() => tick(value => value + 1), 250);
		return () => window.clearInterval(timer);
	}, [waiting]);
	return request && !request.discard ? requestStatus(request, Date.now()) : undefined;
}

export function DetailToggle({ children, open, controls, onClick, className }: {
	children: ReactNode; open: boolean; controls?: string; onClick: () => void; className?: string;
}) {
	return <button type="button" aria-expanded={open} aria-controls={controls} onClick={onClick}
		className={clsx('inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-start font-medium text-fg-2 hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent @max-[34rem]:min-h-8', className)}>
		{children}<ChevronDown size={12} aria-hidden className={clsx('shrink-0 transition-transform', open && 'rotate-180')} />
	</button>;
}

export function RunDiagnostics({ memberId, runId, kind, requestIds, recovered = false, embedded = false }: {
	memberId: string; runId: number; kind: 'response' | 'optimization'; requestIds?: readonly number[]; recovered?: boolean; embedded?: boolean;
}) {
	const query = useInfiniteQuery({
		queryKey: ['runDiagnostics', memberId, runId, kind, requestIds, recovered],
		initialPageParam: 0,
		queryFn: ({ pageParam, signal }) => {
			const search = new URLSearchParams({ kind, after: String(pageParam), display: '1' });
			if (recovered) search.set('recovered', '1');
			for (const id of requestIds ?? []) search.append('requestId', String(id));
			return api<IRunDiagnostics>('GET', `/v1/members/${memberId}/runs/${runId}/diagnostics?${search}`, undefined, {}, signal);
		},
		getNextPageParam: page => page.nextAfter ?? undefined,
	});
	const requests = query.data?.pages.flatMap(page => page.requests) ?? [];
	if (!requests.length && !query.isPending && !query.isError) return null;
	// 诊断接口只返回异常请求；是否有多步要看整轮整理的请求（含格式降级），而不是本页条数。
	const showStep = !embedded || requestIds?.length !== 1;
	return (
		<div className={clsx('space-y-3', !embedded && 'run-detail')}>
			{query.isPending && <div role="status">正在读取请求明细</div>}
			{requests.map(request => <RequestDetails key={request.requestId} request={request} embedded={embedded} showStep={showStep} />)}
			{query.isError && !query.isFetchNextPageError && <TextButton onClick={() => void query.refetch()}>读取失败，重新读取</TextButton>}
			{query.hasNextPage && <TextButton problem={query.isFetchingNextPage && '正在读取'} onClick={() => void query.fetchNextPage()}>
				{query.isFetchNextPageError ? '读取失败，重试载入' : '载入更多'}
			</TextButton>}
		</div>
	);
}

function attemptLabel(attempt: IRequestAttempt): string {
	return attempt.attempt === 1 ? '首次请求' : `第 ${attempt.attempt - 1} 次重试`;
}

function modelLabel(provider: string | null, model: string | null): string | undefined {
	const safe = (value: string | null) => value && /^[\w./@:+-]{1,128}$/.test(value) && !/:\/\/|(?:^|\/)sk[-_]|(?:^|\/)(?:Bearer|eyJ)/i.test(value);
	return safe(provider) && safe(model) ? `${provider} / ${model}` : undefined;
}

function RequestDetails({ request, embedded, showStep }: { request: IRequestDiagnostic; embedded: boolean; showStep: boolean }) {
	const { attempts } = request;
	const multiple = (request.attemptCount ?? 0) > 1;
	const interrupted = request.retryReason === 'runtime_interrupted' || attempts.some(attempt => attempt.status === 'interrupted');
	const outcomeUnknown = attempts.some(attempt => attempt.status === 'interrupted') || interrupted && (request.attemptCount ?? 0) > attempts.length;
	const notSent = request.attemptCount === 0 || request.retryReason === 'preparation_failed';
	const attemptHistory = (multiple || interrupted) && attempts.length > 0;
	const last = attempts.at(-1);
	const finalRecorded = multiple && last?.attempt === request.attemptCount;
	const result = interrupted || notSent || finalRecorded ? undefined
		: !multiple && last?.status === 'failed' ? attemptResult({ ...last, category: last.category ?? request.category })
		: issueLabel({ category: request.category ?? undefined });
	const type = request.kind === 'optimization' ? '整理请求' : '回复请求';
	const actualModels = new Set(attempts.map(attempt => modelLabel(attempt.provider, attempt.model)).filter(Boolean));
	const changedModel = actualModels.size > 1;
	const model = [...actualModels][0] ?? (request.attemptCount === 1 && !notSent ? modelLabel(request.provider, request.model) : undefined);
	const byAttempt = attempts.map(attempt => ({
		attempt, ...attemptFacts(attempt.evidence), model: changedModel ? modelLabel(attempt.provider, attempt.model) : undefined,
	}));
	const technical: Fact[] = cacheFacts(request).filter(([key]) => request.status === 'completed' || key !== '缓存读取');
	const source: Record<string, string> = {
		exact: '普通请求完整实报', append: '普通实报加新增内容', retained: '整理后保留内容估算', first_question: '首问实报加纠错内容',
		segment: '部分整理', environment: '计量环境不同，按目标重算', unverified: '无法确认原输入，按内容重算', no_report: '无可用实报，按内容估算',
	};
	if (request.attemptCount !== 0 && request.predictedInputTokens != null) {
		const context = [request.estimatePartial === 1 && request.estimateReason !== 'segment' && '部分整理', request.estimateReason && source[request.estimateReason],
			request.estimateVersion != null && `v${request.estimateVersion}`].filter(Boolean).join(' · ');
		technical.push(['预计输入', tokenCount(request.predictedInputTokens)]);
		if (context) technical.push(['估算依据', context]);
		if (request.inputBudgetTokens != null) technical.push(['装载预算', tokenCount(request.inputBudgetTokens)]);
	}
	if (request.estimatedInputTokens != null) technical.push(['原始粗估', tokenCount(request.estimatedInputTokens)]);
	if (request.contextWindow != null) technical.push(['配置窗口', tokenCount(request.contextWindow)]);
	if ((request.category === 'timeout' || request.category === 'http_timeout' || request.category === 'network' || request.category === 'stream_interrupted') && request.bodyBytes !== null) {
		technical.push(['请求大小', formatSize(request.bodyBytes)]);
	}
	const usage = [['实报输入', request.inputTokens], ['实报输出', request.outputTokens], ['思考明细', request.reasoningTokens]] as const;
	for (const [label, value] of usage) if (value != null) technical.push([label, tokenCount(value)]);
	if (request.cachedTokens != null && !technical.some(([key]) => key === '缓存读取')) technical.push(['缓存读取', tokenCount(request.cachedTokens)]);
	if (request.outputTokens != null && request.reasoningTokens != null && request.reasoningTokens >= 0 && request.reasoningTokens <= request.outputTokens) {
		technical.push(['非思考输出', tokenCount(request.outputTokens - request.reasoningTokens)]);
	}
	// 同一模型名随排查信息一起复制，单独一个模型名不需要占用折叠区。
	const hasTechnical = changedModel || technical.length > 0 || byAttempt.some(item => item.facts.length > 0);
	const canCopy = hasTechnical || attemptHistory || byAttempt.some(item => item.copyOnly.length > 0);
	if (model && !changedModel) technical.unshift(['模型', model]);
	const heading = `第 ${request.step} 步 · ${type}${result ? ` · ${result}` : ''}`;
	const title = showStep ? heading : result;
	const copied = [`${heading} · ${fullTime(request.startedAt)}`, ...technical.map(factLine), ...byAttempt.flatMap(({ attempt, facts, copyOnly, model }) => [
		...(attemptHistory ? [`${fullTime(attempt.startedAt)} · ${attemptLabel(attempt)} · ${attemptResult(attempt)}${attempt.endedAt === null ? '' : ` · ${elapsedText(attempt.endedAt - attempt.startedAt)}`}${model ? ` · ${model}` : ''}`] : []),
		...facts.map(factLine), ...copyOnly.map(factLine),
	])].join('\n');
	return (
		<section className="min-w-0 space-y-1.5">
			{title && <h3 className="break-words font-medium text-fg">{title}</h3>}
			{notSent && <p>{request.attemptCount === 0 ? '请求未发出。' : '本次重试的请求未发出。'}</p>}
			{interrupted && <p>{outcomeUnknown ? '上次请求结果未确认，重试可能重复发送。' : '运行时退出，自动重试已停止。'}</p>}
			{request.retryReason === 'wait_too_long' && <p>{retryAfterHint(request.retryAfterAt)}</p>}
			{attemptHistory && (
				<ol className={clsx('grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-baseline gap-x-3 tabular-nums @max-[24rem]:gap-x-1.5',
					embedded ? 'w-fit max-w-full gap-y-1' : 'gap-y-1.5')}>
					{byAttempt.map(({ attempt }) => (
						<li key={attempt.attempt} className="col-span-full grid grid-cols-subgrid items-baseline">
							<time className="text-fg-3 @max-[24rem]:max-w-[6em]" title={fullTime(attempt.startedAt)}>{shortTime(attempt.startedAt, request.startedAt)}</time>
							<span>{attemptLabel(attempt)}</span>
							<span className="[overflow-wrap:anywhere]">{attemptResult(attempt)}</span>
							{attempt.endedAt !== null && <span className={clsx('text-fg-3', !embedded && 'text-right')}>{elapsedText(attempt.endedAt - attempt.startedAt)}</span>}
						</li>
					))}
				</ol>
			)}
			{multiple && (request.attemptCount ?? 0) > attempts.length && <p className="text-fg-3">{attemptHistory ? '仅列出已记录的尝试。' : '缺少尝试记录。'}</p>}
			{hasTechnical ? <TechnicalInfo technical={technical} attempts={byAttempt} multiple={multiple} copied={copied} collapsible={attemptHistory} embedded={embedded} />
				: canCopy && <CopyDiagnostics text={copied} />}
		</section>
	);
}

function factLine([label, value]: Fact): string {
	return `${label} ${value}`;
}

function CopyDiagnostics({ text }: { text: string }) {
	const { state, copy } = useCopy();
	return <TextButton className="mt-1" onClick={() => copy(text)}>{state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制排查信息'}</TextButton>;
}

function TechnicalInfo({ technical, attempts, multiple, copied, collapsible, embedded }: {
	technical: readonly Fact[]; attempts: readonly { attempt: IRequestAttempt; facts: readonly Fact[]; model?: string }[];
	multiple: boolean; copied: string; collapsible: boolean; embedded: boolean;
}) {
	const [open, setOpen] = useState(false);
	const id = useId();
	return (
		<div className={collapsible && !embedded ? 'border-t border-line pt-1' : undefined}>
			{collapsible && <DetailToggle className={embedded ? '-ml-1' : undefined} open={open} controls={id} onClick={() => setOpen(value => !value)}>技术信息</DetailToggle>}
			<div id={id} hidden={collapsible && !open}>
				<Facts facts={technical} />
				{attempts.map(({ attempt, facts, model }) => (model || facts.length > 0) && <div key={attempt.attempt} className="mt-1">
					{multiple && <p className="text-fg-3">{attemptLabel(attempt)}</p>}
					<Facts facts={model ? [['模型', model], ...facts] : facts} />
				</div>)}
				<CopyDiagnostics text={copied} />
			</div>
		</div>
	);
}

function Facts({ facts }: { facts: readonly Fact[] }) {
	return facts.length > 0 && <dl className="grid grid-cols-[minmax(5.5rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 py-0.5">
		{facts.map(([label, value]) => <div key={label} className="contents"><dt className="text-fg-3">{label}</dt><dd className="[overflow-wrap:anywhere]">{value}</dd></div>)}
	</dl>;
}
