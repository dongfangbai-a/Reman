import { FAILURE_LABELS } from '../../../src/models/failures.ts';
import type { CacheTotals } from '../../../src/runs/cacheUsage.ts';
import type { IRequestActivity, IRequestAttempt, IRunIssue } from '../../../src/runs/requestDiagnostics.ts';
import { runIssueText } from '../../../src/runs/requestDiagnostics.ts';
import type { IOptimization, IOptimizationRequestRecord, IRunStats } from '../api/types.ts';
import { formatTokens, shortTime } from '../lib/format.ts';

export type ReportedUsage = Pick<IRunStats, 'successfulRequests' | 'inputTokens' | 'cachedTokens' | 'outputTokens' | 'inputReports' | 'cachedReports' | 'outputReports' | 'outputSpeed'>;

export interface UsageMetric {
	readonly kind: 'input' | 'cache' | 'output' | 'speed' | 'duration' | 'cacheWrite' | 'cacheWrite30m' | 'cacheWrite12h';
	readonly text: string;
	readonly title: string;
}

/** 展开时换成精确数字，命中率和读屏说明与概览共用。 */
function usageAmounts(usage: ReportedUsage, exact: boolean): UsageMetric[] {
	const { successfulRequests: n, inputTokens, cachedTokens, outputTokens, inputReports, cachedReports, outputReports } = usage;
	if (!n) return [];
	const metrics: UsageMetric[] = [];
	const amount = (kind: 'input' | 'output', label: string, tokens: number, reports: number) => {
		if (!reports) return;
		const known = reports < n ? '已知' : '';
		const full = tokenCount(tokens);
		metrics.push({ kind, text: `${known ? '已知 ' : ''}${exact ? full : formatTokens(tokens)}`, title: `${known}${label} ${full} tokens${known && `（${reports}/${n} 次）`}` });
	};
	amount('input', '输入', inputTokens, inputReports);
	if (inputReports === n && cachedReports === n && inputTokens > 0 && cachedTokens !== null && cachedTokens <= inputTokens) {
		const text = `${(cachedTokens / inputTokens * 100).toFixed(1)}%`;
		metrics.push({ kind: 'cache', text, title: `缓存命中 ${text} · ${tokenCount(cachedTokens)} tokens` });
	}
	amount('output', '输出', outputTokens, outputReports);
	return metrics;
}

function timedOutput({ successfulRequests, outputSpeed }: ReportedUsage) {
	return outputSpeed && outputSpeed.requests > 0 && outputSpeed.requests <= successfulRequests && outputSpeed.durationMs > 0 && outputSpeed.outputTokens > 0 ? outputSpeed : undefined;
}

export function usageMetrics(usage: ReportedUsage): UsageMetric[] {
	const metrics = usageAmounts(usage, false);
	const outputSpeed = timedOutput(usage);
	if (outputSpeed) {
		const { outputTokens: tokens, durationMs, requests } = outputSpeed;
		const rate = tokens * 1000 / durationMs;
		const text = `${rate < 0.05 ? '<0.1' : rate.toFixed(1)} t/s`;
		metrics.push({ kind: 'speed', text, title: `平均输出速度 ${text}（含思考） · ${requests}/${usage.successfulRequests} 次成功请求 · ${tokenCount(tokens)} tokens / ${durationMs / 1000} 秒` });
	}
	return metrics;
}

const writes = [
	['cacheWrite', '缓存写入', ''], ['cacheWrite30m', '30 分钟写入', '30m '], ['cacheWrite12h', '12 小时写入', '12h '],
] as const;

/** 有的上游只报告分档，不用分档推算总写入。 */
export function hasCacheWrites(run: CacheTotals): boolean {
	return writes.some(([key]) => (run[`${key}Tokens`] ?? 0) > 0 && (run[`${key}Reports`] ?? 0) > 0);
}

/** 按需生成展开区：速度已在标题，补充它的计时窗口；零写入不占一项。 */
export function usageDetails(run: ReportedUsage & CacheTotals) {
	const extra: UsageMetric[] = [];
	const n = run.successfulRequests;
	const coverage = (count: number) => count < n ? `（${count}/${n} 次）` : '';
	const speed = timedOutput(run);
	if (speed) {
		const text = `${speed.durationMs / 1000} 秒${coverage(speed.requests)}`;
		extra.push({ kind: 'duration', text, title: `输出耗时 ${text} · 计时输出 ${tokenCount(speed.outputTokens)} tokens（含思考）` });
	}
	for (const [kind, label, prefix] of writes) {
		const tokens = run[`${kind}Tokens`];
		const reports = run[`${kind}Reports`];
		if (!tokens || !reports) continue;
		const value = `${reports < n ? '已知 ' : ''}${tokenCount(tokens)}`;
		extra.push({ kind, text: `${prefix}${value}${coverage(reports)}`, title: `${label} ${value} tokens${coverage(reports)}` });
	}
	return { amounts: usageAmounts(run, true), extra };
}

export function optimizationUsage(requests: readonly IOptimizationRequestRecord[]) {
	const successful = requests.filter(request => request.status === 'completed' || request.status === undefined && !request.error && typeof request.output === 'string');
	const result = { successfulRequests: successful.length, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0 };
	const speed = { outputTokens: 0, durationMs: 0, requests: 0 };
	for (const request of successful) {
		if (request.outputDurationMs && request.outputDurationMs > 0 && request.outputTokens != null && request.outputTokens > 0) {
			speed.outputTokens += request.outputTokens;
			speed.durationMs += request.outputDurationMs;
			speed.requests++;
		}
		for (const field of ['input', 'cached', 'output'] as const) {
			const count = request[`${field}Tokens`];
			if (typeof count === 'number') {
				result[`${field}Tokens`] += count;
				result[`${field}Reports`]++;
			}
		}
	}
	return { ...result, ...(speed.requests && { outputSpeed: speed }) };
}

export const tokenCount = (value: number) => value.toLocaleString('en-US');

/** 只有相同对话模型、相同窗口的占用才能比较。粗估和整理请求的输入量都不是这里的前后值。 */
export function conversationUsage(record: IOptimization) {
	const before = record.contextUsage?.before;
	const after = record.status === 'completed' ? record.contextUsage?.after ?? undefined : undefined;
	const comparable = !!before && !!after && before.provider === after.provider && before.model === after.model && before.window === after.window;
	const title = after && (comparable
		? `${formatTokens(before.estimatedTokens)} → ${formatTokens(after.estimatedTokens)}`
		: formatTokens(after.estimatedTokens));
	const automatic = record.trigger === 'before_request' || record.trigger === 'after_run';
	const threshold = automatic && before && before.estimatedTokens >= before.window * 0.7 ? Math.ceil(before.window * 0.7) : undefined;
	const blocked = automatic && before?.budgetTokens != null && before.budgetTokens > before.window ? before.budgetTokens : undefined;
	const mode = automatic ? '自动' : record.trigger === 'manual' ? '手动' : '空闲';
	const scope = record.partialTokens == null ? '整理' : ' · 部分整理';
	const trigger = `${mode}${scope}${threshold != null ? '（70%）' : blocked != null ? '（防超限）' : ''}`;
	const timing = { before_request: '请求前', after_run: '运行结束后', manual: '手动触发', idle: '缓存过期前' }[record.trigger];
	const reason = threshold != null ? `自动整理线 ${tokenCount(threshold)}（70%）` : blocked != null ? `装载预算 ${tokenCount(blocked)} 超过窗口` : undefined;
	return { title, trigger, timing, reason, comparable, before, after };
}

/** 只展示本次采用的整理模型。对话前后模型和逐问目标留给详情。 */
export function optimizationModel(record: IOptimization) {
	const { requests, compactionModel, appliedRequestId } = record;
	const selected = requests.find(r => r.requestId === appliedRequestId) ?? requests.at(-1);
	return selected?.target ?? compactionModel;
}

export interface OptimizationAmount {
	readonly kind?: 'input' | 'output';
	readonly text: string;
	readonly note?: string;
}

/** 失败和格式回退计入次数，不计入成功用量；单次成功不再把同一份用量写成合计。 */
export function optimizationTotals(requests: readonly IOptimizationRequestRecord[]) {
	const totals = optimizationUsage(requests);
	const n = totals.successfulRequests;
	const count = requests.reduce((sum, request) => sum + 1 + (request.formatFallbackRequestIds?.length ?? 0), 0);
	const summary: OptimizationAmount[] = [];
	if (count > 1) summary.push({ text: `共 ${count} 次请求${n < count ? `（成功 ${n} 次）` : ''}` });
	if (n > 1) {
		for (const kind of ['input', 'output'] as const) {
			const reports = totals[`${kind}Reports`];
			const label = kind === 'input' ? '输入' : '输出';
			summary.push(reports === n ? { kind, text: tokenCount(totals[`${kind}Tokens`]) }
				: { text: `${label}${reports ? '部分' : ''}未报告` });
		}
	}
	const metrics = usageMetrics(totals);
	const indicators = metrics.filter(metric => metric.kind === 'cache' || metric.kind === 'speed');
	const retries = requests.reduce((sum, request) => sum + (request.automaticRetries ?? 0), 0);
	return { summary, totals, metrics, indicators, retries };
}

/** 实报为主，预计与思考明细随各自的数字显示。缺报不是 0，失败也不当作成功消耗。 */
export function optimizationAmounts(request: IOptimizationRequestRecord) {
	const { predictedInputTokens: prediction, inputTokens, outputTokens, reasoningTokens } = request;
	const amounts: OptimizationAmount[] = [];
	if (request.status !== undefined && request.status !== 'completed' || request.error) {
		if (prediction != null) amounts.push({ text: `预计输入 ${tokenCount(prediction)}` });
		return amounts;
	}
	if (inputTokens == null && outputTokens == null && reasoningTokens == null && prediction == null) {
		if (request.status === 'completed' || typeof request.output === 'string') amounts.push({ text: '用量未报告' });
		return amounts;
	}
	const input: OptimizationAmount = inputTokens == null ? { text: '输入未报告' } : { kind: 'input', text: tokenCount(inputTokens) };
	const output: OptimizationAmount = outputTokens == null ? { text: '输出未报告' } : { kind: 'output', text: tokenCount(outputTokens) };
	amounts.push(prediction == null ? input : { ...input, note: `预计 ${tokenCount(prediction)}` });
	if (reasoningTokens != null && outputTokens != null && reasoningTokens <= outputTokens) {
		amounts.push({ ...output, note: `含思考 ${tokenCount(reasoningTokens)}` });
	} else {
		amounts.push(output);
		if (reasoningTokens != null) amounts.push({ text: `思考 ${tokenCount(reasoningTokens)}` });
	}
	return amounts;
}

export function hasOptimizationSteps(request: IOptimizationRequestRecord): boolean {
	return !!(optimizationAmounts(request).length || request.reasoning || typeof request.output === 'string' || request.retryReason || request.retryMode
		|| (request.problemCount ?? request.problems.length) > 0 || request.formatFallbackRequestIds?.length);
}

export function optimizationStageLabel(index: number, request: IOptimizationRequestRecord, appliedRequestId?: number): string {
	const name = index === 0 ? '首次' : '重试';
	if (request.requestId === appliedRequestId) return `${name}（已采用）`;
	if (request.status === 'failed') return `${name}（失败）`;
	if (request.status === 'stopped') return `${name}（已停止）`;
	return appliedRequestId == null ? name : `${name}（未采用）`;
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
