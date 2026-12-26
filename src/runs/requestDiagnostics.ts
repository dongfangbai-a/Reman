import { notFound } from '../common/errors.ts';
import type { Database } from '../database/database.ts';
import type { FailureCategory, FailureEvidence, RetryDecision, RetryReason } from '../models/failures.ts';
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

export interface IRequestDiagnostic {
	readonly requestId: number;
	readonly kind: RunKind;
	readonly provider: string;
	readonly model: string;
	readonly status: RunStatus;
	readonly attemptCount: number | null;
	readonly contextWindow: number | null;
	readonly estimatedInputTokens: number | null;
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

// 建议时间针对使运行结束的最后一个逻辑请求。无时间但有等待上限决定时返回 NULL。
export function runRetryAfter(db: Database, runId: number): number | null | undefined {
	return db.get<{ retryAfterAt: number | null }>(`SELECT retry_after_at AS retryAfterAt FROM (
		SELECT retry_reason, retry_after_at FROM model_requests WHERE run_id = ? ORDER BY request_id DESC LIMIT 1
	) WHERE retry_reason = 'wait_too_long'`, runId)?.retryAfterAt;
}

export function recoverRequestAttempts(db: Database, writeOptional: (write: () => void) => void = write => write()): void {
	// 首次尝试走主表，只有异常才添明细。重启时没有得到上游结束时间。
	writeOptional(() => db.run(`INSERT INTO model_request_attempts (request_id, attempt, started_at, status, provider, model)
		SELECT request.request_id, 1, request.attempt_started_at, 'interrupted',
			CASE WHEN run.start_reason IS NOT NULL THEN request.provider END,
			CASE WHEN run.start_reason IS NOT NULL THEN request.model END
		FROM model_requests request JOIN runs run ON run.run_id = request.run_id
		WHERE request.status = 'running' AND request.attempt_count = 1 AND request.attempt_started_at IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM run_continuations WHERE request_id = request.request_id)
		ON CONFLICT (request_id, attempt) DO NOTHING`));
	writeOptional(() => db.run(`UPDATE model_request_attempts SET status = 'interrupted' WHERE status = 'running'
		AND request_id IN (SELECT request_id FROM model_requests WHERE status = 'running'
			AND NOT EXISTS (SELECT 1 FROM run_continuations WHERE request_id = model_requests.request_id))`));
}

export function readRunDiagnostics(db: Database, memberId: string, runId: number, options: {
	readonly after?: number; readonly limit?: number; readonly kind?: RunKind; readonly requestIds?: readonly number[]; readonly recovered?: boolean;
}): IRunDiagnostics {
	if (!db.get('SELECT 1 FROM runs WHERE member_id = ? AND run_id = ?', memberId, runId)) throw notFound('没有这次运行');
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
	const rows = db.all<Omit<IRequestDiagnostic, 'attempts'>>(`
		SELECT request_id AS requestId, kind, provider, model, status, attempt_count AS attemptCount,
			context_window AS contextWindow, estimated_input_tokens AS estimatedInputTokens, body_bytes AS bodyBytes,
			image_count AS imageCount, image_base64_bytes AS imageBase64Bytes, started_at AS startedAt, ended_at AS endedAt,
			failure_category AS category, retry_reason AS retryReason, retry_after_at AS retryAfterAt,
			input_tokens AS inputTokens, cached_tokens AS cachedTokens, output_tokens AS outputTokens
		FROM model_requests request WHERE run_id = ? AND request_id > ?
			AND (status IN ('failed', 'stopped') OR attempt_count > 1)
			${options.recovered ? `AND ${RECOVERED_OPTIMIZATION}` : ''}
			${options.kind === undefined ? '' : 'AND kind = ?'} ${options.requestIds?.length ? `AND request_id IN (${options.requestIds.map(() => '?').join(', ')})` : ''}
		ORDER BY request_id LIMIT ?
	`, runId, options.after ?? 0, ...(options.kind === undefined ? [] : [options.kind]),
		...options.requestIds ?? [], limit + 1);
	const hasMore = rows.length > limit;
	if (hasMore) rows.pop();
	if (!rows.length) return { requests: [], nextAfter: null };
	const attempts = db.all<Omit<IRequestAttempt, 'evidence' | 'decision'> & {
		requestId: number; evidenceJson: string | null; decisionJson: string | null;
	}>(`
		SELECT request_id AS requestId, attempt, provider, model, started_at AS startedAt, ended_at AS endedAt, status, category, basis,
			evidence_json AS evidenceJson, decision_json AS decisionJson, summary
		FROM model_request_attempts WHERE request_id IN (${rows.map(() => '?').join(', ')})
			AND (status <> 'running' OR request_id IN (SELECT request_id FROM model_requests WHERE run_id = ? AND status = 'running'))
		ORDER BY request_id, attempt
	`, ...rows.map(row => row.requestId), runId);
	const byRequest = new Map<number, IRequestAttempt[]>();
	for (const { requestId, evidenceJson, decisionJson, ...attempt } of attempts) {
		const details = byRequest.get(requestId) ?? [];
		details.push({ ...attempt, evidence: evidenceJson && JSON.parse(evidenceJson), decision: decisionJson && JSON.parse(decisionJson) });
		byRequest.set(requestId, details);
	}
	return {
		requests: rows.map(row => ({ ...row, attempts: byRequest.get(row.requestId) ?? [] })),
		nextAfter: hasMore ? rows.at(-1)!.requestId : null,
	};
}
