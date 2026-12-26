import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { failureLabel, type RetryReason } from '../../../src/models/failures.ts';
import type { IRequestActivity, IRequestDiagnostic, IRunDiagnostics } from '../../../src/runs/requestDiagnostics.ts';
import { api } from '../api/client.ts';
import { elapsedText, formatTokens, fullTime } from '../lib/format.ts';
import { CopyButton } from '../ui/CopyButton.tsx';
import { TextButton } from '../ui/TextButton.tsx';
import { useStickyHeader } from './sticky.tsx';

const REASONS: Record<RetryReason, string> = {
	retry: '安排自动重试', stopped: '用户或运行时停止', forbidden: '上游指示禁止重试', input_limit: '输入超限', quota: '额度或余额不足',
	runtime_interrupted: '运行时退出时中断', not_retryable: '当前类别不可自动重试', exhausted: '已用完当前类别的重试次数', wait_too_long: '上游建议等待超过 60 秒，已停止自动等待',
};
const STATUS = { running: '等待响应', completed: '成功', failed: '失败', stopped: '已停止', interrupted: '运行时中断' };

function retryAfterHint(at: number | null | undefined): string | undefined {
	if (at === undefined) return undefined;
	return at === null ? '上游建议的等待时长超出可显示范围' : `上游建议 ${fullTime(at)} 后重试`;
}

export function withRetryAfterHint(error: string | null, at: number | null | undefined): string {
	const hint = retryAfterHint(at);
	return hint === undefined ? error ?? '' : `${hint} · 自动重试已停止`;
}

export function requestStatus(request: IRequestActivity, now: number): string {
	if (!request.retry) return `${request.streaming ? '输出中' : '等待响应'} · 第${request.attempt}次尝试`;
	const seconds = Math.max(0, Math.ceil((request.retry.at - now) / 1000));
	return `${failureLabel(request.retry.category)} · ${seconds}秒后重试 · 第${request.attempt + 1}次尝试（最多重试${request.retry.maxRetries}次）`;
}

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

export function RunDiagnostics({ memberId, runId, kind, requestIds, coverage, recovery }: {
	memberId: string; runId: number; kind: 'response' | 'optimization'; requestIds?: readonly number[]; coverage?: string;
	recovery?: { readonly title: ReactNode; readonly summary?: string };
}) {
	const [open, setOpen] = useState(false);
	const detailsId = useId();
	const sticky = useStickyHeader<HTMLDivElement>(open, () => setOpen(value => !value));
	return (
		<div className="mt-1 text-xs text-fg-2">
			<div ref={sticky.ref} style={sticky.style} className={sticky.className}>
				<button type="button" aria-expanded={open} aria-controls={detailsId} onClick={sticky.toggle}
					className={recovery ? 'flex w-full flex-wrap items-baseline gap-x-2 py-0.5 text-left text-fg-3 hover:text-fg-2' : 'px-1 py-0.5 text-accent'}>
					{recovery ? (
						<>
							<span className="flex items-center gap-1">
								<ChevronRight size={13} aria-hidden className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
								{recovery.title}
							</span>
							{recovery.summary && <span>{recovery.summary}</span>}
						</>
					) : open ? '收起请求诊断' : '请求诊断'}
				</button>
			</div>
			<div id={detailsId} hidden={!open}>
				{open && <DiagnosticPages memberId={memberId} runId={runId} kind={kind} requestIds={requestIds} coverage={coverage} recovered={!!recovery} />}
			</div>
		</div>
	);
}

function DiagnosticPages({ memberId, runId, kind, requestIds, coverage, recovered }: {
	memberId: string; runId: number; kind: 'response' | 'optimization'; requestIds?: readonly number[]; coverage?: string; recovered: boolean;
}) {
	const query = useInfiniteQuery({
		queryKey: ['runDiagnostics', memberId, runId, kind, requestIds, recovered],
		initialPageParam: 0,
		queryFn: ({ pageParam, signal }) => {
			const search = new URLSearchParams({ kind, after: String(pageParam) });
			if (recovered) search.set('recovered', '1');
			for (const id of requestIds ?? []) search.append('requestId', String(id));
			return api<IRunDiagnostics>('GET', `/v1/members/${memberId}/runs/${runId}/diagnostics?${search}`, undefined, {}, signal);
		},
		getNextPageParam: page => page.nextAfter ?? undefined,
	});
	return (
		<div className="space-y-2 py-1">
			{coverage && <div className="text-fg-3">{coverage}</div>}
			{query.isPending && <div className="text-fg-3">正在读取请求诊断</div>}
			{query.isError && <TextButton onClick={() => void query.refetch()}>读取失败，重新读取</TextButton>}
			{query.data?.pages.flatMap(page => page.requests.map(request => <RequestDetails key={request.requestId} request={request} recovered={recovered} />))}
			{query.data?.pages[0]?.requests.length === 0 && <div className="text-fg-3">没有异常请求明细</div>}
			{query.hasNextPage && <TextButton problem={query.isFetchingNextPage && '正在读取'} onClick={() => void query.fetchNextPage()}>载入更多</TextButton>}
		</div>
	);
}

function volume(bytes: number | null): string {
	if (bytes === null) return '未知';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function usageToken(value: number | null): string {
	return value === null ? '未知' : formatTokens(value);
}

function RequestDetails({ request, recovered }: { request: IRequestDiagnostic; recovered: boolean }) {
	const title = `${request.provider} / ${request.model} · 请求 ${request.requestId}`;
	const facts = [
		`配置窗口 ${request.contextWindow === null ? '未知' : formatTokens(request.contextWindow)}`,
		`估算输入 ${request.estimatedInputTokens === null ? '未知' : formatTokens(request.estimatedInputTokens)}`,
		`图片 ${request.imageCount ?? '未知'} · Base64 ${volume(request.imageBase64Bytes)}`,
		`实测请求 JSON ${volume(request.bodyBytes)}`,
		`输入 ${usageToken(request.inputTokens)} · 缓存 ${usageToken(request.cachedTokens)} · 输出 ${usageToken(request.outputTokens)}`,
		`请求开始 ${fullTime(request.startedAt)} · ${request.endedAt === null ? '结束时间未知' : `${recovered ? '恢复' : '结束'} ${fullTime(request.endedAt)}`}`,
	];
	const attempts = request.attempts.map((attempt, index) => {
		const evidence = attempt.evidence;
		const decision = attempt.decision;
		const next = request.attempts[index + 1];
		return [
			`第 ${attempt.attempt} 次 · ${STATUS[attempt.status]} · ${attempt.provider && attempt.model ? `${attempt.provider} / ${attempt.model}` : '模型未知'} · ${fullTime(attempt.startedAt)} · 耗时 ${attempt.endedAt === null ? '未知' : elapsedText(attempt.endedAt - attempt.startedAt)}`,
			attempt.summary,
			evidence?.httpStatus !== undefined && `连接 HTTP ${evidence.httpStatus}`,
			evidence?.upstreamStatus !== undefined && `上游报告 HTTP ${evidence.upstreamStatus}`,
			evidence?.reportedStatuses && `上游状态字段冲突：${evidence.reportedStatuses.map(item => `${item.source} ${item.status}`).join('、')}`,
			evidence?.code && `错误码 ${evidence.code}`,
			evidence?.type && `错误类型 ${evidence.type}`,
			evidence?.reportedCodes?.length && `错误码字段：${evidence.reportedCodes.map(item => `${item.source} ${item.value}`).join('、')}`,
			evidence?.reportedTypes?.length && `错误类型字段：${evidence.reportedTypes.map(item => `${item.source} ${item.value}`).join('、')}`,
			evidence?.reportedRetries && `重试指示：${evidence.reportedRetries.map(item => `${item.source} ${item.allowed ? '允许' : '禁止'}`).join('、')}`,
			attempt.basis && `依据 ${attempt.basis}`,
			evidence?.requestId && `上游请求 ID ${evidence.requestId}`,
			evidence?.responseId && `上游响应 ID ${evidence.responseId}`,
			evidence?.retrySource && `重试指示来自 ${evidence.retrySource}`,
			evidence?.conflictingRetry && '上游重试指示冲突',
			decision && `${REASONS[decision.reason]} · 自动重试上限 ${decision.maxRetries}`,
			decision && retryAfterHint(decision.retryAfterAt ?? (decision.retryAfterMs === undefined ? undefined : null)),
			decision?.waitMs !== undefined && `计划等待 ${elapsedText(decision.waitMs)}`,
			decision?.nextAt !== undefined && next && attempt.endedAt !== null && `实际间隔 ${elapsedText(Math.max(0, next.startedAt - attempt.endedAt))}`,
		].filter(Boolean).join(' · ');
	});
	return (
		<div className="group/copy min-w-0 rounded-md border border-line px-2 py-1.5">
			<div className="flex items-baseline gap-1"><strong className="min-w-0 break-words font-medium">{title}</strong><CopyButton text={[title, ...facts, ...attempts].join('\n')} /></div>
			<div className="break-words text-fg-3">{facts.join(' · ')}</div>
			{request.attemptCount === null && <div>旧版无尝试明细</div>}
			{request.attemptCount === 0 && <div>未调用模型</div>}
			{request.attemptCount !== null && request.attemptCount > attempts.length && <div>部分尝试明细未能保存</div>}
			{attempts.length > 0 && <ol className="mt-1 space-y-1">{attempts.map((text, index) => <li key={request.attempts[index]!.attempt} className="break-words">{text}</li>)}</ol>}
		</div>
	);
}
