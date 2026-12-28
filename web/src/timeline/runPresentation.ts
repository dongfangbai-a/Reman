import { FAILURE_LABELS } from '../../../src/models/failures.ts';
import type { IRequestActivity, IRequestAttempt, IRunIssue } from '../../../src/runs/requestDiagnostics.ts';
import { runIssueText } from '../../../src/runs/requestDiagnostics.ts';
import type { IOptimizationRequestRecord, IRunStats } from '../api/types.ts';
import { formatTokens, shortTime } from '../lib/format.ts';

export type ReportedUsage = Pick<IRunStats, 'successfulRequests' | 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'inputReports' | 'cachedReports' | 'outputReports'>;

export function reportedUsage(usage: ReportedUsage): string {
	const { successfulRequests, inputTokens, cachedTokens, outputTokens, inputReports, cachedReports, outputReports } = usage;
	if (!successfulRequests) return '';
	const cacheComplete = inputReports === successfulRequests && cachedReports === successfulRequests && inputTokens > 0 && cachedTokens !== null;
	return [
		inputReports > 0 && `${inputReports < successfulRequests ? '已知输入' : '输入'} ${formatTokens(inputTokens)}`,
		cacheComplete && `缓存命中 ${(cachedTokens / inputTokens * 100).toFixed(1)}%`,
		outputReports > 0 && `${outputReports < successfulRequests ? '已知输出' : '输出'} ${formatTokens(outputTokens)}`,
	].filter(Boolean).join(' · ');
}

export function optimizationUsage(requests: readonly IOptimizationRequestRecord[]) {
	const successful = requests.filter(request => request.status === 'completed' || request.status === undefined && typeof request.output === 'string' && !request.error);
	const result = { successfulRequests: successful.length, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0 };
	for (const request of successful) {
		for (const field of ['input', 'cached', 'output'] as const) {
			const count = request[`${field}Tokens`];
			if (typeof count === 'number') {
				result[`${field}Tokens`] += count;
				result[`${field}Reports`]++;
			}
		}
	}
	return result;
}

export function hasOptimizationSteps(request: IOptimizationRequestRecord): boolean {
	return !!(request.reasoning || typeof request.output === 'string' || request.retryReason || request.retryMode
		|| (request.problemCount ?? request.problems.length) > 0 || request.formatFallbackRequestIds?.length);
}

export function optimizationStageLabel(index: number, request: IOptimizationRequestRecord, appliedRequestId?: number): string {
	const name = index === 0 ? '首次整理' : '重新整理';
	if (request.requestId === appliedRequestId) return `${name} · 已采用`;
	if (request.status === 'failed') return `${name} · 未成功`;
	if (request.status === 'stopped') return `${name} · 已停止`;
	return name;
}

export function retryCountText(count: number): string {
	return count > 0 ? `自动重试 ${count} 次` : '';
}

export function issueLabel(issue: IRunIssue | undefined): string | undefined {
	if (issue?.code === 'sdk_stopped') return '请求中止';
	if (issue?.code === 'result_unknown') return '结果未确认';
	if (issue?.code) return runIssueText(issue);
	const category = issue?.category;
	return category && category !== 'unknown' && category !== 'stopped' ? FAILURE_LABELS[category] : undefined;
}

const ATTEMPT_STATUS = { running: '等待响应', completed: '成功', failed: '失败', stopped: '已停止', interrupted: '结果未确认' };

export function attemptResult(attempt: Pick<IRequestAttempt, 'status' | 'category' | 'evidence'>): string {
	if (attempt.status !== 'failed') return ATTEMPT_STATUS[attempt.status];
	const { category, evidence } = attempt;
	if (category === 'client_error' && evidence) {
		const status = (evidence.httpStatus ?? 0) >= 400 ? evidence.httpStatus : evidence.upstreamStatus;
		if (status === 401 || evidence.code === 'invalid_api_key' || evidence.code === 'authentication_error') return '认证失败';
		if (status === 403 || evidence.code === 'permission_denied') return '权限不足';
	}
	return issueLabel({ category: category ?? undefined }) ?? ATTEMPT_STATUS.failed;
}

export type Fact = readonly [label: string, value: string];

/** 只取诊断接口已经脱敏的字段。服务商编号随对应尝试复制，不进入界面。 */
export function attemptFacts(evidence: IRequestAttempt['evidence']) {
	const facts: Fact[] = [];
	const copyOnly: Fact[] = [];
	if (!evidence) return { facts, copyOnly };
	if (evidence.httpStatus && evidence.httpStatus >= 400) facts.push(['响应状态', `HTTP ${evidence.httpStatus}`]);
	if (evidence.upstreamStatus && evidence.upstreamStatus >= 400 && evidence.upstreamStatus !== evidence.httpStatus) facts.push(['上游报告', `HTTP ${evidence.upstreamStatus}`]);
	if (evidence.code) facts.push(['错误码', evidence.code]);
	if (evidence.type && evidence.type !== evidence.code) facts.push(['错误类型', evidence.type]);
	const trace = evidence.transport;
	if (trace && (trace.recoveredAfterCompleted || ['sdk.connection', 'sdk.timeout', 'stream.interrupted'].includes(evidence.source))) {
		if (trace.recoveredAfterCompleted) facts.push(['传输收尾', '断开前已收到完整响应']);
		if (trace.transportErrorCode) facts.push(['网络错误码', trace.transportErrorCode]);
		const phase = trace.completedReceived ? '收到完成事件' : trace.outputStarted ? '已开始输出'
			: trace.firstEventReceived ? '已收到流事件' : trace.responseHeadersReceived ? '已收到响应头'
			: trace.requestBodySent ? '已发完请求正文' : trace.connectionEstablished ? '已建立连接' : undefined;
		if (phase) facts.push(['最后观测阶段', phase]);
		if (trace.connectionReused !== undefined) facts.push(['连接', trace.connectionReused ? '复用' : '新建']);
		if (trace.firstResponseMs !== undefined) facts.push(['收到响应头用时', `${trace.firstResponseMs} ms`]);
	}
	if (evidence.requestId) copyOnly.push(['服务商请求 ID', evidence.requestId]);
	if (evidence.responseId) copyOnly.push(['服务商响应 ID', evidence.responseId]);
	return { facts, copyOnly };
}

export function retryAfterHint(at: number | null | undefined, now = Date.now()): string | undefined {
	if (at === undefined) return undefined;
	return at === null ? '服务商建议等待更长时间。已停止自动重试。'
		: `服务商建议 ${shortTime(Math.ceil(at / 1000) * 1000, now)} 后再试。已停止自动重试。`;
}

export function currentIssueText(status: 'failed' | 'interrupted', issue: IRunIssue | undefined, canRetry: boolean, retryAfterAt?: number | null): string {
	const short = issueLabel(issue);
	const hint = retryAfterHint(retryAfterAt);
	if (hint) return short ? `${short}。${hint}` : hint;
	if (issue?.code === 'position_unknown') return `${short}。${canRetry ? '请先检查已有结果，再决定是否重试。' : '请先检查已有结果。'}`;
	if (issue?.code === 'result_unknown') return canRetry ? '上次请求结果未确认，重试可能重复发送。' : '上次请求结果未确认。';
	if (issue?.code === 'model_unconfigured') return '尚未配置默认模型，请在模型设置中选择。';
	if (issue?.code === 'model_unavailable') return '对话模型不可用，请检查配置或切换模型。';
	if (issue?.code === 'compaction_model_unavailable') return '整理模型不可用，请检查整理模型设置。';
	if (issue?.code === 'compaction_budget') return '整理模型的上下文窗口太小，请换用支持更长输入的模型。';
	if (issue?.code === 'local_input_limit') return '输入超限，请缩短输入或切换模型。';
	if (issue?.category === 'quota') return '额度不足，请检查账户或切换模型。';
	if (issue?.category === 'input_limit') return '输入超限，请整理上下文或切换模型。';
	if (issue?.category === 'network') return '网络连接失败，请检查网络。';
	if (issue?.category === 'rate_limit' || issue?.category === 'unknown_rate_limit') {
		const reason = issue.category === 'rate_limit' ? '模型服务限流' : '请求受限';
		return canRetry ? `${reason}，请稍后重试。` : `${reason}。`;
	}
	if (short) return /[。！？]$/.test(short) ? short : `${short}。`;
	return `上次运行${status === 'failed' ? '失败' : '中断'}${canRetry ? '，可重试' : ''}。`;
}

export function requestStatus(request: IRequestActivity, now: number): string {
	if (!request.retry) return request.attempt > 1 ? `正在第 ${request.attempt - 1} 次重试` : request.streaming ? '输出中' : '等待响应';
	const seconds = Math.max(0, Math.ceil((request.retry.at - now) / 1000));
	return `${seconds} 秒后自动重试`;
}
