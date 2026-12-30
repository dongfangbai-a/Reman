import { randomUUID } from 'node:crypto';
import { invalid, RuntimeError } from '../common/errors.ts';
import type { EventHub } from '../common/events.ts';
import type { Database } from '../database/database.ts';
import type { FailureCategory, RetryDecision } from '../models/failures.ts';
import type { IModelUsage } from '../models/client.ts';

export interface IScheduledRetry {
	readonly createdAt: number;
	readonly dueAt: number;
	readonly revision: string;
}

export type RunStartReason = 'wake' | 'retry' | 'resume' | 'scheduled_retry' | 'compaction_recovery' | 'tool_continuation' | 'manual' | 'after_run' | 'idle';
export type RunStopReason = 'paused' | 'deleted' | 'sdk_stopped' | 'result_unknown' | 'recovery_incomplete' | 'failed';

export interface IRetryWait {
	readonly attempt: number;
	readonly decision: RetryDecision & { readonly nextAt: number };
	readonly category: FailureCategory;
	readonly usage?: IModelUsage;
}

export type RunPhase = 'prepare' | 'request' | 'calling' | 'waiting' | 'tools' | 'completed' | 'failed' | 'optimization_prepare' | 'optimization_returned';
export interface IRunContinuation {
	readonly runId: number;
	readonly memberId: string;
	readonly requestId: number | null;
	readonly phase: RunPhase;
	readonly through: number;
	readonly nextAt: number | null;
	readonly retryJson: string | null;
	readonly progress: string | null;
}

export const CONTINUATION_FIELDS = `run_id AS runId, member_id AS memberId, request_id AS requestId, phase,
	through_item_id AS through, next_at AS nextAt, retry_json AS retryJson, progress`;

/** 成员预约只负责一次资格检查。运行登记和到期消费用同一外层事务。 */
export class ScheduledRetries {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly failedChecks = new Map<string, { revision: string; retryAt: number }>();

	private readonly db: Database;
	private readonly events: EventHub;
	private readonly now: () => number;
	private readonly enabled: () => boolean;
	private readonly check: (memberId: string, now: number, appointment: IScheduledRetry | null) => boolean;

	constructor(db: Database, events: EventHub, now: () => number, enabled: () => boolean, check: (memberId: string, now: number, appointment: IScheduledRetry | null) => boolean) {
		this.db = db;
		this.events = events;
		this.now = now;
		this.enabled = enabled;
		this.check = check;
	}

	get(memberId: string): IScheduledRetry | null {
		return this.db.get<IScheduledRetry>(`SELECT created_at AS createdAt, due_at AS dueAt, revision FROM scheduled_retries WHERE member_id = ?`, memberId) ?? null;
	}

	set(memberId: string, minutes: number, expectedRevision: string | null, mayCreate: () => void): { scheduledRetry: IScheduledRetry; now: number } {
		return this.db.transaction(() => {
			const previous = this.get(memberId);
			if ((previous?.revision ?? null) !== expectedRevision) throw retryConflict();
			if (!previous) mayCreate();
			const now = this.now();
			const dueAt = now + minutes * 60_000;
			if (!Number.isSafeInteger(minutes) || minutes <= 0 || !Number.isSafeInteger(dueAt) || dueAt > 8_640_000_000_000_000) throw invalid('请输入有效的正整数分钟');
			const revision = randomUUID();
			this.db.run(`INSERT INTO scheduled_retries (member_id, created_at, due_at, revision) VALUES (?, ?, ?, ?)
				ON CONFLICT(member_id) DO UPDATE SET created_at = excluded.created_at, due_at = excluded.due_at, revision = excluded.revision`, memberId, now, dueAt, revision);
			this.changed(memberId);
			return { scheduledRetry: { createdAt: now, dueAt, revision }, now };
		});
	}

	cancel(memberId: string, revision: string): void {
		this.db.transaction(() => {
			const previous = this.get(memberId);
			if (!previous) return;
			if (previous.revision !== revision) throw retryConflict();
			this.db.run('DELETE FROM scheduled_retries WHERE member_id = ?', memberId);
			this.changed(memberId);
		});
	}

	remove(memberId: string): void {
		this.db.afterCommit(() => { if (this.failedChecks.delete(memberId)) this.arm(); });
		if (this.db.run('DELETE FROM scheduled_retries WHERE member_id = ?', memberId).changes) this.changed(memberId);
	}

	consume(memberId: string, now: number, previous = this.get(memberId)): boolean {
		if (!previous || previous.dueAt > now) return false;
		const removed = this.db.run('DELETE FROM scheduled_retries WHERE member_id = ? AND revision = ? AND due_at <= ?', memberId, previous.revision, now).changes !== 0;
		if (removed) {
			this.db.afterCommit(() => this.failedChecks.delete(memberId));
			this.changed(memberId);
		}
		return removed;
	}

	/** 后台检查返回 undefined 表示到期预约暂缓，原运行机会也保留。 */
	checkMember(memberId: string): boolean | undefined {
		if (!this.enabled()) return false;
		const now = this.now();
		const appointment = this.get(memberId);
		const due = appointment && appointment.dueAt <= now ? appointment : undefined;
		const failed = this.failedChecks.get(memberId);
		const revision = due?.revision ?? failed?.revision;
		if (revision === undefined) return this.check(memberId, now, appointment);
		if (failed?.revision === revision && failed.retryAt > now) return undefined;
		try {
			const started = this.check(memberId, now, appointment);
			if (this.failedChecks.delete(memberId)) this.arm();
			return started;
		} catch {
			this.failedChecks.set(memberId, { revision, retryAt: this.now() + 60_000 });
			console.error('检查成员的定时重试或待办失败，稍后再次检查', memberId);
			this.arm();
			return undefined;
		}
	}

	checkDue(): void {
		if (!this.enabled()) return;
		try {
			const now = this.now();
			const members = new Set(this.db.all<{ memberId: string }>(
				'SELECT member_id AS memberId FROM scheduled_retries WHERE due_at <= ? ORDER BY due_at, member_id', now,
			).map(row => row.memberId));
			for (const [memberId, failed] of this.failedChecks) if (failed.retryAt <= now) members.add(memberId);
			for (const memberId of members) this.checkMember(memberId);
		} finally {
			this.arm();
		}
	}

	arm(): void {
		this.close();
		if (!this.enabled()) return;
		const appointments = this.db.all<{ memberId: string; dueAt: number; revision: string }>(
			'SELECT member_id AS memberId, due_at AS dueAt, revision FROM scheduled_retries ORDER BY due_at, member_id',
		);
		let next = Infinity;
		// 改期或取消后仍需复查故障期间积压的独立唤醒。
		for (const failed of this.failedChecks.values()) next = Math.min(next, failed.retryAt);
		for (const { memberId, dueAt, revision } of appointments) {
			const failed = this.failedChecks.get(memberId);
			next = Math.min(next, failed?.revision === revision ? Math.max(dueAt, failed.retryAt) : dueAt);
			if (next <= dueAt) break;
		}
		if (!Number.isFinite(next)) return;
		// 重查时钟，兼顾挂起、回拨和超长等待。
		this.timer = setTimeout(() => this.checkDue(), Math.min(60_000, Math.max(25, next - this.now())));
		this.timer.unref();
	}

	close(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private changed(memberId: string): void {
		this.db.afterCommit(() => this.arm());
		this.events.emit({ type: 'scheduledRetry.changed', memberId });
	}
}

function retryConflict(): RuntimeError {
	return new RuntimeError('scheduled_retry_conflict', '定时重试已变更，请刷新后再试', 409);
}
