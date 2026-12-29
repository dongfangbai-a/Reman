import { cacheUsage, type ICacheUsage } from '../models/promptCache.ts';
import { notFound } from '../common/errors.ts';
import type { Database } from '../database/database.ts';
import { FAILURE_LABELS, failureSummary, readFailureCategory, safeHttpStatus, safeIdentifier, safeTransport, type FailureCategory, type FailureEvidence, type RetryDecision, type RetryReason } from '../models/failures.ts';
import type { IOptimization, IOptimizationRequestRecord } from '../timeline/timeline.ts';
import type { RunKind, RunStatus } from './runs.ts';

export interface IRequestActivity {
	readonly requestId: number;
	readonly attempt: number;
	readonly discard?: true;
	readonly streaming?: true;
	readonly retry?: { readonly at: number; readonly maxRetries: number; readonly category: FailureCategory };
}

export interface IRequestAttempt {
	readonly attempt: number;
	readonly provider: string | null;
	readonly model: string | null;
	readonly startedAt: number;
	readonly endedAt: number | null;
	readonly status: RunStatus | 'interrupted';
	readonly category: FailureCategory | null;
	readonly basis: string | null;
	readonly evidence: Omit<FailureEvidence, 'retryAfter'> | null;
	readonly decision: RetryDecision | null;
	readonly summary: string | null;
}

export interface IRequestDiagnostic extends ICacheUsage {
	readonly requestId: number;
	readonly step: number;
	readonly kind: RunKind;
	readonly provider: string;
	readonly model: string;
	readonly status: RunStatus;
	readonly attemptCount: number | null;
	readonly contextWindow: number | null;
	readonly estimatedInputTokens: number | null;
	readonly predictedInputTokens?: number | null;
	readonly inputBudgetTokens?: number | null;
	readonly estimateBasis?: string | null;
	readonly estimateReason?: string | null;
	readonly estimatePartial?: number | null;
	readonly estimateVersion?: number | null;
	readonly reasoningTokens?: number | null;
	readonly bodyBytes: number | null;
	readonly imageCount: number | null;
	readonly imageBase64Bytes: number | null;
	readonly startedAt: number;
	readonly endedAt: number | null;
	readonly category: FailureCategory | null;
	readonly retryReason: RetryReason | null;
	readonly inputTokens: number | null;
	readonly cachedTokens: number | null;
	readonly outputTokens: number | null;
	readonly retryAfterAt: number | null;
	readonly attempts: readonly IRequestAttempt[];
}

export interface IRunDiagnostics {
	readonly requests: readonly IRequestDiagnostic[];
	readonly nextAfter: number | null;
}

// 兼容此前 v41 的恢复记录：当时未写入原因枚举，普通停止已有明确原因。
export const RECOVERED_OPTIMIZATION = `request.kind = 'optimization' AND request.status = 'stopped'
	AND request.attempt_count > 0 AND (request.retry_reason = 'runtime_interrupted' OR request.retry_reason IS NULL)`;

const localFailureText = {
	model_unconfigured: '尚未配置默认模型',
	model_unavailable: '对话模型不可用',
	compaction_model_unavailable: '整理模型不可用',
	local_input_limit: '本次输入超过对话模型的上下文长度',
	compaction_budget: '当前整理模型的上下文窗口太小',
	compaction_stalled: '整理后上下文仍然过长',
	compaction_cooldown: '上下文整理正在冷却',
};
export type LocalRunFailure = keyof typeof localFailureText;

export function readLocalRunFailure(value: unknown): LocalRunFailure | undefined {
	return typeof value === 'string' && Object.hasOwn(localFailureText, value) ? value as LocalRunFailure : undefined;
}

export interface IRunIssue {
	readonly code?: LocalRunFailure | 'position_unknown' | 'result_unknown' | 'recovery_incomplete' | 'sdk_stopped' | 'deleted' | 'tool_results' | 'storage_fault' | 'preparation_failed' | 'optimization_failed';
	readonly category?: FailureCategory;
	readonly retryReason?: RetryReason;
	readonly automaticRetries?: number;
}

export const EXCEPTIONAL_REQUEST = `(request.attempt_count > 1 OR request.status IN ('failed', 'stopped'))`;

const sources = ['sdk.abort', 'sdk.http', 'sdk.stream', 'sdk.timeout', 'sdk.connection', 'stream.interrupted',
	'response.failed', 'response.completed', 'response.incomplete', 'event.error', 'local'] as const satisfies readonly FailureEvidence['source'][];

// 只用主表摘要判断单次失败。重试及旧中断另按主键检查经过是否存在，不读证据或重试决定。
export const DETAIL_CANDIDATE = `${EXCEPTIONAL_REQUEST} AND (
	(request.status = 'failed' AND (request.attempt_count = 0 OR request.retry_reason IN ('preparation_failed', 'wait_too_long')
		OR request.failure_category IN (${Object.keys(FAILURE_LABELS).map(category => `'${category}'`).join(', ')})))
	OR (request.status = 'stopped' AND request.retry_reason = 'runtime_interrupted')
	OR (request.status IN ('failed', 'stopped') AND (request.input_tokens IS NOT NULL OR request.cached_tokens IS NOT NULL OR request.output_tokens IS NOT NULL
		OR request.cache_write_tokens IS NOT NULL OR request.cache_write_30m_tokens IS NOT NULL OR request.cache_write_12h_tokens IS NOT NULL))
	OR EXISTS (SELECT 1 FROM model_request_attempts attempt WHERE attempt.request_id = request.request_id
		AND (attempt.status = 'interrupted' OR (request.attempt_count > 1 AND attempt.status <> 'running'))))`;

export interface IRequestIssueRow {
	readonly kind: RunKind;
	readonly status: RunStatus;
	readonly category: string | null;
	readonly retryReason: string | null;
	readonly attemptCount: number | null;
}

export const LAST_REQUEST_ISSUE = `(SELECT json_object('kind', kind, 'status', status, 'category', failure_category,
	'retryReason', retry_reason, 'attemptCount', attempt_count) FROM model_requests WHERE run_id = run.run_id ORDER BY request_id DESC LIMIT 1)`;

export function requestIssue(row: IRequestIssueRow | undefined): IRunIssue | undefined {
	if (row?.status !== 'failed' && row?.status !== 'stopped') return undefined;
	const category = readFailureCategory(row.category);
	if (row.retryReason === 'runtime_interrupted') return { code: 'result_unknown' };
	const retryReason = readRetryReason(row.retryReason);
	const automaticRetries = row.attemptCount === null ? undefined : Math.max(0, row.attemptCount - 1);
	if (row.status === 'failed' && (row.attemptCount === 0 || retryReason === 'preparation_failed')) return { code: 'preparation_failed', automaticRetries };
	if (category === undefined && retryReason === undefined && automaticRetries === undefined) return undefined;
	return { category, retryReason, automaticRetries };
}

const retryReasons = new Set<RetryReason>(['retry', 'stopped', 'forbidden', 'input_limit', 'quota', 'not_retryable', 'exhausted', 'wait_too_long', 'runtime_interrupted', 'preparation_failed']);

function readRetryReason(value: unknown): RetryReason | undefined {
	return retryReasons.has(value as RetryReason) ? value as RetryReason : undefined;
}

// 建议时间针对使运行结束的最后一个逻辑请求。无时间但有等待上限决定时返回 NULL。
export function runRetryAfter(db: Database, runId: number): number | null | undefined {
	return db.get<{ retryAfterAt: number | null }>(`SELECT retry_after_at AS retryAfterAt FROM (
		SELECT retry_reason, retry_after_at FROM model_requests WHERE run_id = ? ORDER BY request_id DESC LIMIT 1
	) WHERE retry_reason = 'wait_too_long'`, runId)?.retryAfterAt;
}

export function recoverRequestAttempts(db: Database, writeOptional: (write: () => void) => void = write => write()): void {
	// 首次尝试走主表，只有异常才添明细。重启时没有得到上游结束时间。
	writeOptional(() => db.run(`INSERT INTO model_request_attempts (request_id, attempt, started_at, status, provider, model, requested_fast_mode, response_service_tier)
		SELECT request.request_id, 1, request.attempt_started_at, 'interrupted',
			CASE WHEN run.start_reason IS NOT NULL THEN request.provider END,
			CASE WHEN run.start_reason IS NOT NULL THEN request.model END, request.requested_fast_mode, request.response_service_tier
		FROM model_requests request JOIN runs run ON run.run_id = request.run_id
		WHERE request.status = 'running' AND request.attempt_count = 1 AND request.attempt_started_at IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM run_continuations WHERE request_id = request.request_id)
		ON CONFLICT (request_id, attempt) DO NOTHING`));
	writeOptional(() => db.run(`UPDATE model_request_attempts SET status = 'interrupted' WHERE status = 'running'
		AND request_id IN (SELECT request_id FROM model_requests WHERE status = 'running'
			AND NOT EXISTS (SELECT 1 FROM run_continuations WHERE request_id = model_requests.request_id))`));
}

export function readRunDiagnostics(db: Database, memberId: string, runId: number, options: {
	readonly after?: number; readonly limit?: number; readonly kind?: RunKind; readonly requestIds?: readonly number[]; readonly recovered?: boolean; readonly display?: boolean;
}): IRunDiagnostics {
	if (!db.get('SELECT 1 FROM runs WHERE member_id = ? AND run_id = ?', memberId, runId)) throw notFound('没有这次运行');
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
	const rows = db.all<Omit<IRequestDiagnostic, 'attempts'> & { writes: number | null; short: number | null; long: number | null }>(`
		SELECT request_id AS requestId, kind, provider, model, status, attempt_count AS attemptCount,
			(SELECT COUNT(*) FROM model_requests step WHERE step.run_id = request.run_id AND step.request_id <= request.request_id) AS step,
			context_window AS contextWindow, estimated_input_tokens AS estimatedInputTokens, body_bytes AS bodyBytes,
			predicted_input_tokens AS predictedInputTokens, input_budget_tokens AS inputBudgetTokens, estimate_version AS estimateVersion,
			estimate_basis AS estimateBasis, estimate_reason AS estimateReason, estimate_partial AS estimatePartial, reasoning_tokens AS reasoningTokens,
			image_count AS imageCount, image_base64_bytes AS imageBase64Bytes, started_at AS startedAt, ended_at AS endedAt,
			failure_category AS category, retry_reason AS retryReason, retry_after_at AS retryAfterAt,
			input_tokens AS inputTokens, cached_tokens AS cachedTokens, output_tokens AS outputTokens,
			cache_write_tokens AS writes, cache_write_30m_tokens AS short, cache_write_12h_tokens AS long
		FROM model_requests request WHERE run_id = ? AND request_id > ?
			AND (${options.display ? DETAIL_CANDIDATE : EXCEPTIONAL_REQUEST})
			${options.recovered ? `AND ${RECOVERED_OPTIMIZATION}` : ''}
			${options.kind === undefined ? '' : 'AND kind = ?'} ${options.requestIds?.length ? `AND request_id IN (${options.requestIds.map(() => '?').join(', ')})` : ''}
		ORDER BY request_id LIMIT ?
	`, runId, options.after ?? 0, ...(options.kind === undefined ? [] : [options.kind]),
		...options.requestIds ?? [], limit + 1);
	const hasMore = rows.length > limit;
	if (hasMore) rows.pop();
	if (!rows.length) return { requests: [], nextAfter: null };
	const attempts = db.all<Omit<IRequestAttempt, 'evidence' | 'decision' | 'summary'> & {
		requestId: number; evidenceJson: string | null; decisionJson: string | null;
	}>(`
		SELECT request_id AS requestId, attempt, provider, model, started_at AS startedAt, ended_at AS endedAt, status, category, basis,
			evidence_json AS evidenceJson, decision_json AS decisionJson
		FROM model_request_attempts WHERE request_id IN (${rows.map(() => '?').join(', ')})
			AND (status <> 'running' OR request_id IN (SELECT request_id FROM model_requests WHERE run_id = ? AND status = 'running'))
		ORDER BY request_id, attempt
	`, ...rows.map(row => row.requestId), runId);
	const byRequest = new Map<number, IRequestAttempt[]>();
	for (const { requestId, evidenceJson, decisionJson, ...attempt } of attempts) {
		const details = byRequest.get(requestId) ?? [];
		const evidence = readEvidence(evidenceJson);
		const category = readFailureCategory(attempt.category) ?? null;
		details.push({ ...attempt, category, basis: safeIdentifier(attempt.basis) ?? null, evidence, decision: readDecision(decisionJson),
			summary: category && evidence ? failureSummary(evidence, category) : null });
		byRequest.set(requestId, details);
	}
	return {
		requests: rows.map(({ writes, short, long, ...row }) => ({ ...row, ...cacheUsage(row.inputTokens, row.cachedTokens, writes, short, long),
			category: readFailureCategory(row.category) ?? null,
			retryReason: readRetryReason(row.retryReason) ?? null, attempts: byRequest.get(row.requestId) ?? [] })),
		nextAfter: hasMore ? rows.at(-1)!.requestId : null,
	};
}

// runIssueText 也在网页端使用。这里不能从依赖 node:fs 的读文件模块引入运行时值。
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readObject(json: string | null): Record<string, unknown> | undefined {
	if (!json) return undefined;
	try {
		const value: unknown = JSON.parse(json);
		return isRecord(value) ? value : undefined;
	} catch { return undefined; }
}

function readEvidence(json: string | null): IRequestAttempt['evidence'] {
	const data = readObject(json);
	if (!data || !sources.includes(data.source as FailureEvidence['source'])) return null;
	const reported = <T>(key: string, fields: (row: Record<string, unknown>, source: string) => T | undefined): T[] | undefined => {
		const list = data[key];
		if (!Array.isArray(list)) return undefined;
		return list.slice(0, 32).flatMap(row => {
			const source = isRecord(row) && safeIdentifier(row.source);
			const entry = source ? fields(row, source) : undefined;
			return entry === undefined ? [] : [entry];
		});
	};
	const identifier = (row: Record<string, unknown>, source: string) => {
		const value = safeIdentifier(row.value);
		return value === undefined ? undefined : { value, source };
	};
	return {
		source: data.source as FailureEvidence['source'], transport: safeTransport(data.transport),
		httpStatus: safeHttpStatus(data.httpStatus), upstreamStatus: safeHttpStatus(data.upstreamStatus),
		code: safeIdentifier(data.code), type: safeIdentifier(data.type), parameter: safeIdentifier(data.parameter),
		codeSource: safeIdentifier(data.codeSource), typeSource: safeIdentifier(data.typeSource),
		requestId: safeIdentifier(data.requestId), responseId: safeIdentifier(data.responseId),
		upstreamStatusSource: safeIdentifier(data.upstreamStatusSource), retrySource: safeIdentifier(data.retrySource),
		conflictingRetry: typeof data.conflictingRetry === 'boolean' ? data.conflictingRetry : undefined,
		retryAllowed: typeof data.retryAllowed === 'boolean' ? data.retryAllowed : undefined,
		reportedCodes: reported('reportedCodes', identifier), reportedTypes: reported('reportedTypes', identifier),
		reportedStatuses: reported('reportedStatuses', (row, source) => {
			const status = safeHttpStatus(row.status);
			return status === undefined ? undefined : { status, source };
		}),
		reportedRetries: reported('reportedRetries', (row, source) => typeof row.allowed === 'boolean' ? { allowed: row.allowed, source } : undefined),
	};
}

function readDecision(json: string | null): RetryDecision | null {
	const data = readObject(json);
	const reason = readRetryReason(data?.reason);
	if (!data || !reason) return null;
	const number = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	const maxRetries = number(data.maxRetries);
	if (maxRetries === undefined) return null;
	const date = (value: unknown) => (number(value) ?? Infinity) <= 8_640_000_000_000_000 ? number(value) : undefined;
	return { reason, maxRetries, retryAfterAt: date(data.retryAfterAt), retryAfterMs: number(data.retryAfterMs), nextAt: date(data.nextAt), waitMs: number(data.waitMs) };
}

/** 按页批量补齐整理请求状态和明细资格，使用请求表核对成员和运行归属。 */
export function optimizationPresentation(db: Database, memberId: string, records: readonly IOptimization[]): IOptimization[] {
	const ids = records.flatMap(record => record.requests.flatMap(request => [request.requestId, ...request.formatFallbackRequestIds ?? []]));
	const rows = ids.length ? db.all<IRequestIssueRow & { requestId: number; runId: number; details: 0 | 1;
		predicted: number | null; budget: number | null; provider: string; model: string; window: number; reasoning: number | null }>(`
		SELECT request.request_id AS requestId, request.run_id AS runId, request.kind, request.status,
			request.predicted_input_tokens AS predicted, request.input_budget_tokens AS budget, request.provider, request.model,
			request.context_window AS window, request.reasoning_tokens AS reasoning,
			request.failure_category AS category, request.retry_reason AS retryReason, request.attempt_count AS attemptCount,
			CASE WHEN ${DETAIL_CANDIDATE} THEN 1 ELSE 0 END AS details
		FROM model_requests request JOIN runs run ON run.run_id = request.run_id
		WHERE request.request_id IN (SELECT value FROM json_each(?)) AND run.member_id = ? AND request.kind = 'optimization'`, JSON.stringify(ids), memberId) : [];
	const byId = new Map(rows.map(row => [row.requestId, row]));
	return records.map(record => {
		const lookup = (id: number) => {
			const row = byId.get(id);
			return record.runId === undefined || row?.runId === record.runId ? row : undefined;
		};
		const storedRunIds = new Set(record.requests.map(request => lookup(request.requestId)?.runId).filter(id => id !== undefined));
		const runId = record.runId ?? (storedRunIds.size === 1 ? [...storedRunIds][0] : undefined);
		const requests = record.requests.map(request => {
			const row = lookup(request.requestId);
			return presentOptimizationRequest({ ...request, status: row?.status ?? optimizationRequestStatus(request),
				...(row && row.predicted !== null && { predictedInputTokens: row.predicted, inputBudgetTokens: row.budget,
					target: { provider: row.provider, model: row.model, window: row.window }, reasoningTokens: row.reasoning }),
			});
		});
		const local = readLocalRunFailure(record.issue?.code);
		const issue = record.status === 'failed' ? local ? { code: local }
			: requestIssue(lookup(record.requests.at(-1)?.requestId ?? 0)) ?? { code: 'optimization_failed' as const } : undefined;
		const hasDiagnostics = runId !== undefined && record.requests.some(request => [request.requestId, ...request.formatFallbackRequestIds ?? []].some(id => {
			const row = lookup(id);
			return row?.runId === runId && !!row?.details;
		}));
		return { ...record, runId, requests, issue, hasDiagnostics, error: record.status === 'failed' ? runIssueText(issue) ?? '整理失败' : null,
			stopReason: record.stopReason ? '整理后上下文仍然过长' : undefined };
	});
}

export function optimizationRequestStatus(request: IOptimizationRequestRecord): RunStatus | undefined {
	return request.status ?? (request.error ? 'failed' : typeof request.output === 'string' ? 'completed' : undefined);
}

export function presentOptimizationRequest(request: IOptimizationRequestRecord): IOptimizationRequestRecord {
	const status = optimizationRequestStatus(request);
	const { formatFallbackUsage: _, error, ...fields } = request;
	return { ...fields, status, ...(error && { error: '整理请求失败' }), retries: [],
		...(status !== 'completed' && { inputTokens: null, cachedTokens: null, outputTokens: null, reasoningTokens: null }) };
}

const localIssueText: Record<NonNullable<IRunIssue['code']>, string> = {
	...localFailureText,
	position_unknown: '无法确认上次处理到了哪条消息',
	result_unknown: '上次请求的结果无法确认',
	recovery_incomplete: '运行中断，无法恢复处理阶段',
	sdk_stopped: '模型服务中止了请求',
	deleted: '上次运行因成员删除而中断',
	tool_results: '上次运行中断，仍有工具结果待处理',
	storage_fault: '运行状态写入失败，请在存储恢复后重启运行时',
	preparation_failed: '模型请求准备失败',
	optimization_failed: '上下文整理失败',
};

export function runIssueText(issue: IRunIssue | undefined): string | undefined {
	if (issue?.code) return localIssueText[issue.code];
	if (issue?.category && issue.category !== 'unknown') return failureSummary({ source: 'local' }, issue.category);
	return undefined;
}
