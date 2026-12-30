import type { EventHub } from '../common/events.ts';
import type { Database } from '../database/database.ts';
import type { ICompactionState, IOptimization } from '../timeline/timeline.ts';

export const OPTIMIZE_RATIO = 0.7;
const COOLDOWN_MS = 7 * 60_000;
const MAX_FAILURES = 3;
const MAX_ROUNDS = 3;
const MAX_STALLED = 2;
const MIN_CHUNK_PROGRESS = 0.2;

/** 一次连压共用这份预算，手动和空闲只执行一轮。 */
export interface IRounds {
	full: number;
	stalled: number;
}

/** 生效与能否继续请求分开判断。比较进展用前后两次估算，放行用校准后的输入。 */
export function compactionProgress(rounds: IRounds, chunk: number | undefined, freed: number, low: boolean, needsMore: boolean) {
	if (chunk !== undefined) {
		rounds.stalled = freed < chunk * MIN_CHUNK_PROGRESS ? rounds.stalled + 1 : 0;
		return needsMore && rounds.stalled >= MAX_STALLED ? { reason: '分段整理连续两轮各缩小不足该段可处理内容的 20%', limit: true } : {};
	}
	rounds.stalled = 0;
	rounds.full++;
	if (!needsMore) return {};
	if (rounds.full >= MAX_ROUNDS) return { reason: '已连续整理 3 轮', limit: true };
	if (low) return { reason: '已采用减少量较小的整理方案', shortfall: true };
	if (freed <= 0) return { reason: '整理后上下文没有变短', shortfall: true };
	return {};
}

interface IEntry {
	itemId: number;
	state: ICompactionState;
	timer?: NodeJS.Timeout;
}

/** 每个成员只保留最近有效记录的调度字段，历史只在启动或恢复成员时读。 */
export class CompactionSchedule {
	private readonly entries = new Map<string, IEntry>();
	private readonly db: Database;
	private readonly events: EventHub;
	private readonly now: () => number;
	private readonly wake: (memberId: string) => void;

	constructor(db: Database, events: EventHub, now: () => number, wake: (memberId: string) => void) {
		this.db = db;
		this.events = events;
		this.now = now;
		this.wake = wake;
	}

	get(memberId: string): ICompactionState {
		return this.entries.get(memberId)?.state ?? {};
	}

	until(memberId: string): number | undefined {
		const until = this.get(memberId).until;
		return until && until > this.now() ? until : undefined;
	}

	/** 达标或应用后变短才清除失败次数。无进展轮次不增加也不中断此前的失败计数。 */
	next(memberId: string, record: IOptimization, options: {
		high: boolean; blockedThrough?: number; blockedRunId?: number; limit?: boolean; shortfall?: boolean; needsMore?: boolean; freed?: number;
	}): ICompactionState {
		const last = this.get(memberId);
		const cooling = (last.until ?? 0) > record.endedAt;
		const reset = !!last.until && !cooling;
		const failed = record.status === 'failed';
		const previousFailures = reset ? 0 : last.failures ?? 0;
		const noProgress = options.needsMore && options.freed !== undefined && options.freed <= 0;
		const failures = failed ? Math.min(MAX_FAILURES, previousFailures + 1) : noProgress ? previousFailures : 0;
		const shortfalls = options.shortfall ? Math.min(MAX_FAILURES, 1 + (reset ? 0 : last.shortfalls ?? 0)) : 0;
		const start = options.limit || failures >= MAX_FAILURES || shortfalls >= MAX_FAILURES || (cooling && (failed || options.needsMore));
		// 上一批读完后可能没再整理。新批即便全靠静默积压唤醒，也有自己的一次恢复机会。
		const previous = last.blockedThrough && this.db.get(`
			SELECT 1 FROM member_states WHERE member_id = ? AND seen_through_item_id < ?`, memberId, last.blockedThrough)
			? last.blockedThrough : undefined;
		const released = previous && !failed && !options.needsMore && !last.recovered ? previous : undefined;
		const blockedThrough = options.blockedThrough ?? (failed || options.needsMore ? previous : released);
		// 旧批未读时，只有新增的真正唤醒能刷新机会，整理卡片和静默消息都不能。
		const recovered = last.recovered === true && previous !== undefined && blockedThrough !== undefined && !this.db.get(`
			SELECT 1 FROM timeline_items WHERE member_id = ? AND item_id > ? AND item_id <= ? AND wakes = 1 LIMIT 1`,
			memberId, previous, blockedThrough);
		return {
			...(failures ? { failures } : {}), ...(shortfalls ? { shortfalls } : {}),
			...(start ? { until: record.endedAt + COOLDOWN_MS, blocksReplies: options.high } : {}),
			...(blockedThrough ? { blockedThrough, blockedRunId: options.blockedRunId ?? last.blockedRunId, recovered, ...(released && { ready: true }) } : {}),
		};
	}

	/** 低占用冷却后积压到七成，不再为每条积压消息拼一遍上下文。重启时按实际输入重新判断。 */
	defer(memberId: string): void {
		const entry = this.entries.get(memberId);
		if (!entry || entry.state.blocksReplies) return;
		const state = { ...entry.state, blocksReplies: true };
		this.db.run(`UPDATE timeline_items SET payload_json = json_set(payload_json, '$.schedule', json(?)) WHERE member_id = ? AND item_id = ?`, JSON.stringify(state), memberId, entry.itemId);
		this.db.afterCommit(() => { entry.state = state; });
		this.events.emit({ type: 'compactionCooldown.changed', memberId });
	}

	/** 在到期唤醒之前写入已领取标识，重启、独立整理收尾或迟到的定时器都不能重复领取。 */
	claim(memberId: string, through: number): void {
		const entry = this.entries.get(memberId);
		if (!entry) return;
		const state = { ...entry.state, blockedThrough: through, recovered: true, ready: undefined };
		this.db.run(`UPDATE timeline_items SET payload_json = json_set(payload_json, '$.schedule', json(?))
			WHERE member_id = ? AND item_id = ? AND kind = 'optimization'`, JSON.stringify(state), memberId, entry.itemId);
		this.db.afterCommit(() => { entry.state = state; });
	}

	restore(memberId: string): void {
		if (this.entries.has(memberId)) return;
		// 新记录自带累计值。只有旧版本失败记录才需要再往前数，停止、损坏的记录一律跳过。
		let before = Number.MAX_SAFE_INTEGER;
		let failures = 0;
		let latest: { itemId: number; endedAt: number } | undefined;
		while (failures < MAX_FAILURES) {
			const row = this.db.get<{ id: number; status: string; ended: number; schedule: string | null }>(`
				SELECT item_id AS id, json_extract(payload_json, '$.status') AS status,
					json_extract(payload_json, '$.endedAt') AS ended, json_extract(payload_json, '$.schedule') AS schedule
				FROM timeline_items WHERE member_id = ? AND item_id < ? AND kind = 'optimization'
					AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') IN ('completed','failed')
						AND json_type(payload_json, '$.endedAt') = 'integer' AND json_type(payload_json, '$.requests') = 'array' END
				ORDER BY item_id DESC LIMIT 1`, memberId, before);
			if (!row) break;
			latest ??= { itemId: row.id, endedAt: row.ended };
			if (row.schedule !== null && failures === 0) {
				const state = readState(row.schedule, row.ended);
				this.set(memberId, row.id, state, false);
				return;
			}
			if (row.status !== 'failed') break;
			failures++;
			before = row.id;
		}
		const state = latest && failures ? {
			failures, ...(failures >= MAX_FAILURES ? { until: latest.endedAt + COOLDOWN_MS, blocksReplies: true } : {}),
		} : {};
		// 没有记录也缓存，后续 member.changed 仅在成员恢复时才需要重新读。
		this.set(memberId, latest?.itemId ?? 0, state, false);
	}

	/** 只在写入记录的事务已提交后更新缓存。 */
	set(memberId: string, itemId: number, state: ICompactionState, notify = true): void {
		const previous = this.until(memberId);
		const blocked = this.get(memberId).blocksReplies;
		this.remove(memberId);
		const entry: IEntry = { itemId, state };
		this.entries.set(memberId, entry);
		if (this.until(memberId)) this.arm(memberId, entry);
		if (notify && (previous !== this.until(memberId) || (previous && blocked !== state.blocksReplies))) {
			this.events.emit({ type: 'compactionCooldown.changed', memberId });
		}
	}

	private arm(memberId: string, entry: IEntry): void {
		entry.timer = setTimeout(() => {
			if (this.entries.get(memberId) !== entry) return;
			if (this.until(memberId)) return this.arm(memberId, entry);
			try {
				this.events.emit({ type: 'compactionCooldown.changed', memberId });
				this.wake(memberId);
			} catch (error) {
				console.error('整理冷却到期后检查待办失败：', error);
			}
		}, Math.min(COOLDOWN_MS, Math.max(1, entry.state.until! - this.now())));
		entry.timer.unref();
	}

	remove(memberId: string): void {
		clearTimeout(this.entries.get(memberId)?.timer);
		this.entries.delete(memberId);
	}

	close(): void {
		for (const memberId of this.entries.keys()) this.remove(memberId);
	}
}

function readState(raw: string, endedAt: number): ICompactionState {
	let value: ICompactionState;
	try {
		value = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!value || typeof value !== 'object') return {};
	const count = (n?: number) => n && Number.isSafeInteger(n) && n > 0 ? Math.min(MAX_FAILURES, n) : 0;
	return {
		failures: count(value.failures), shortfalls: count(value.shortfalls),
		...(value.until === endedAt + COOLDOWN_MS ? { until: value.until, blocksReplies: value.blocksReplies === true } : {}),
		...(value.blockedThrough && Number.isSafeInteger(value.blockedThrough) && value.blockedThrough > 0
			? { blockedThrough: value.blockedThrough, blockedRunId: Number.isSafeInteger(value.blockedRunId) ? value.blockedRunId : undefined, recovered: value.recovered === true, ...(value.ready === true && { ready: true }) } : {}),
	};
}
