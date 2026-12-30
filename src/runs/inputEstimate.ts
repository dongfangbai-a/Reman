import { createHash, createHmac } from 'node:crypto';
import type { Database } from '../database/database.ts';
import type { IMember } from '../members/members.ts';
import type { IModelResponse } from '../models/client.ts';
import type { IModelRef, IResolvedModel } from '../models/config.ts';
import { replayOutput, type IUnitShape } from './context.ts';
import { ESTIMATE_VERSION, estimateTokens, fingerprint } from './tokens.ts';

export type UsageBasis = 'anchor' | 'record' | 'scaled' | 'estimate';
export type EstimateReason = 'exact' | 'append' | 'retained' | 'environment' | 'unverified' | 'no_report';
export interface IMeasuredUsage {
	readonly tokens: number;
	readonly basis: UsageBasis;
	readonly budget: number;
	readonly raw: number;
	/** 整理装载还需要固定开销、未折算的安全量及低估保护倍率。 */
	readonly fixed: number;
	readonly adjusted: number;
	readonly safety: number;
	readonly reason: EstimateReason;
}

/** 仅整理范围选择需要保留每个前缀的累计值；普通请求和用量查询只取末值。 */
export interface IPrefixTotals {
	readonly adjusted: number[];
	readonly cumulative: number[];
	readonly budgets: number[];
}

interface IReport {
	readonly requestId: number;
	readonly actual: number;
	readonly raw: number;
	readonly output?: { readonly digest: string; readonly tokens: number };
}

/** 只在内存中对照一次实际输入。不得持久化逐单元清单。 */
interface IProjection extends IReport {
	readonly units: readonly (readonly [string, string])[];
	readonly retained?: boolean;
	readonly replacements?: ReadonlyMap<number, number>;
}

interface IBoundary {
	readonly count: number;
	readonly digest: string;
	readonly through: number;
}
interface IProof extends IBoundary {
	readonly scope: string;
	readonly fixed: string;
	readonly raw: number;
}
interface IAnchor extends IProof, IReport {
	readonly version: number;
	readonly attempt: number;
	/** 连续环境内首个有效锚。即使重新切回同名模型，也不能复用上一代的输出。 */
	readonly since: number;
	readonly retained?: boolean;
}

export function measurementScope(key: string, memberId: string, model: IResolvedModel, effort: string | null): string {
	const { provider, entry } = model;
	return createHmac('sha256', key).update(JSON.stringify([ESTIMATE_VERSION, memberId, provider.id, entry.model, provider.baseUrl,
		provider.endpointMode, provider.apiKey, effort, entry.vision])).digest('base64url');
}

// 工具组中的第一项可能被移除，不能因此把同一请求的剩余输出认成全新的组。
export const replayKey = (unit: IUnitShape) => unit.kind === 'request' ? `request:${unit.requestId}` : `item:${unit.itemIds[0]}`;
const positive = (value?: number): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0;
const fixedKey = (prefix: readonly object[], tools: readonly object[]) => fingerprint([tools, prefix]);

function boundary(units: readonly IUnitShape[]): IBoundary {
	const hash = createHash('sha256');
	let through = 0;
	for (const unit of units) {
		hash.update(replayKey(unit)).update(':').update(unit.tokens.digest).update('\n');
		for (const id of unit.itemIds) through = Math.max(through, id);
	}
	return { count: units.length, digest: hash.digest('base64url'), through };
}

/** 位置仅用于找到候选，始终用身份、形态和顺序摘要复验。派生范围中可能穿插了新摘要。 */
function covered(anchor: IAnchor, units: readonly IUnitShape[]): readonly IUnitShape[] | undefined {
	const candidates = anchor.retained ? units.filter(u => u.itemIds[0]! > 0 && u.itemIds[0]! <= anchor.through) : units.slice(0, anchor.count);
	if (candidates.length === anchor.count && boundary(candidates).digest === anchor.digest) return candidates;
}

export function retainedTokens(actual: number, raw: number, kept: number): number {
	return kept === 0 ? 0 : Math.min(actual, kept + Math.max(0, actual - raw));
}

/** 一次顺序累计。完整前缀永远用实报；裁剪后的 K 只做一次局部保护，新增 N 不折算。 */
export function projectInput(fixed: number, units: readonly IUnitShape[], anchor?: IProjection, live = false, fallback: EstimateReason = 'no_report', totals?: IPrefixTotals) {
	const positions = anchor && new Map(anchor.units.map(([id, digest], index) => [id, { digest, index }]));
	let raw = fixed, kept = fixed, keptRaw = fixed, keptBudget = fixed, extra = 0, last = -1;
	let prefix = !anchor?.retained, usedOutput = false, tailReserve = 0;
	let valid = !!anchor && positions!.size === anchor.units.length;
	let predicted = anchor ? prefix && !anchor.units.length ? anchor.actual : retainedTokens(anchor.actual, anchor.raw, fixed) : fixed;
	let budget = predicted;
	if (totals) {
		totals.adjusted[0] = fixed;
		totals.cumulative[0] = totals.budgets[0] = predicted;
	}
	for (let i = 0; anchor && valid && i < units.length; i++) {
		const unit = units[i]!;
		const { tokens } = unit;
		const size = tokens.other + tokens.thinking;
		raw += size;
		const match = positions!.get(replayKey(unit));
		if (match) {
			if (match.index <= last || match.digest !== tokens.digest) { valid = false; break; }
			last = match.index;
			prefix &&= last === i;
			keptRaw += size;
			kept += size;
			const amount = unit.requestId === null ? undefined : anchor.replacements?.get(unit.requestId);
			const change = tokens.output && positive(amount) ? amount - tokens.output.raw : 0;
			kept += change;
			// 两组的偏差方向可能相反。不能拿一组的下调抵消另一组的上调。
			keptBudget += size + Math.max(0, change);
		} else {
			if (last + 1 < anchor.units.length) prefix = false;
			extra += size;
			if (unit.kind === 'request' && unit.requestId === anchor.requestId && anchor.output && tokens.output?.digest === anchor.output.digest) {
				if (usedOutput) { valid = false; break; }
				usedOutput = true;
				// 生成量不证明下次回放的费用。只为这一组被下调的未覆盖输出保留原空间。
				tailReserve = Math.max(0, tokens.output.raw - anchor.output.tokens);
				extra += anchor.output.tokens - tokens.output.raw;
			}
		}
		const complete = prefix && last + 1 === anchor.units.length;
		const estimate = complete ? anchor.actual : retainedTokens(anchor.actual, anchor.raw, kept);
		predicted = estimate + extra;
		// 只对发生重组的旧范围，独立检查不采用生成量折扣时所需的空间。绝不改变七成触发值。
		const reserve = complete ? estimate : retainedTokens(anchor.actual, anchor.raw, keptBudget);
		budget = reserve + extra + tailReserve;
		if (totals) {
			totals.cumulative[i + 1] = predicted;
			totals.budgets[i + 1] = budget;
			totals.adjusted[i + 1] = (complete ? keptRaw : keptBudget) + extra + tailReserve;
		}
		if (!Number.isSafeInteger(raw) || !Number.isSafeInteger(kept) || !Number.isSafeInteger(keptBudget)
			|| !Number.isSafeInteger(extra) || !Number.isSafeInteger(predicted) || !Number.isSafeInteger(budget)) valid = false;
	}
	if (!valid || !anchor) {
		raw = fixed;
		if (totals) totals.adjusted[0] = totals.cumulative[0] = totals.budgets[0] = fixed;
		for (let i = 0; i < units.length; i++) {
			const { tokens } = units[i]!;
			raw += tokens.other + tokens.thinking;
			if (totals) totals.adjusted[i + 1] = totals.cumulative[i + 1] = totals.budgets[i + 1] = raw;
		}
		return { raw, measured: { raw, fixed, adjusted: raw, safety: 1, tokens: raw, budget: raw, basis: 'estimate', reason: anchor ? 'unverified' : fallback } as IMeasuredUsage };
	}
	const intact = prefix && last + 1 === anchor.units.length;
	const measured: IMeasuredUsage = {
		raw, fixed, budget, tokens: predicted, adjusted: (intact ? keptRaw : keptBudget) + extra + tailReserve,
		safety: Math.max(1, anchor.actual / Math.max(1, anchor.raw)), basis: intact ? live ? 'anchor' : 'record' : 'scaled',
		reason: intact ? units.length === anchor.units.length ? 'exact' : 'append' : 'retained',
	};
	return { raw, measured };
}

/** 一份当前锚。数据库保存签名后的紧凑边界，内存不缓存正文或历次请求。 */
export class InputEstimates {
	private readonly db: Database;
	private readonly key: string;
	private readonly current: (member: IMember) => (IModelRef & { scope: string }) | undefined;
	private readonly live = new Map<string, number>();
	private readonly pending = new Map<string, IProof>();

	constructor(db: Database, key: string, current: InputEstimates['current']) {
		this.db = db;
		this.key = key;
		this.current = current;
	}

	scope(memberId: string, model: IResolvedModel, effort: string | null): string {
		return measurementScope(this.key, memberId, model, effort);
	}

	private signature(value: string): string {
		return createHmac('sha256', this.key).update(value).digest('base64url');
	}

	private read(memberId: string): IAnchor | undefined {
		const json = this.db.get<{ value: string | null }>('SELECT input_anchor_json AS value FROM member_states WHERE member_id = ?', memberId)?.value;
		if (!json) return;
		try {
			const { anchor, signature } = JSON.parse(json);
			if (anchor?.version === ESTIMATE_VERSION && this.signature(JSON.stringify(anchor)) === signature) return anchor;
		} catch { /* 损坏时不按名称追认历史请求。 */ }
	}

	private save(id: string, anchor: IAnchor): void {
		const json = JSON.stringify({ anchor, signature: this.signature(JSON.stringify(anchor)) });
		this.db.run('UPDATE member_states SET input_anchor_json = ? WHERE member_id = ?', json, id);
	}

	forget(memberId: string): void {
		this.live.delete(memberId);
		this.pending.delete(memberId);
	}

	/** A → B → A 中即使没发过请求，也不能复活 A。 */
	changed(member: IMember): void {
		const id = member.memberId;
		const anchor = this.read(id);
		const pending = this.pending.get(id);
		if (!anchor && !pending) return;
		const scope = member.deleted ? undefined : this.current(member)?.scope;
		if (pending && pending.scope !== scope) this.pending.delete(id);
		if (anchor && anchor.scope !== scope) {
			this.db.run('UPDATE member_states SET input_anchor_json = NULL WHERE member_id = ?', id);
			this.db.afterCommit(() => this.live.delete(id));
		}
	}

	start(member: IMember, scope: string, prefix: readonly object[], tools: readonly object[], units: readonly IUnitShape[], raw: number, reason?: EstimateReason): void {
		// 正常路径已在 project 中核过整包依据。只有环境不符才需要在新尝试前作废旧锚。
		if (reason === 'environment') this.changed(member);
		this.pending.set(member.memberId, { scope, fixed: fixedKey(prefix, tools), raw, ...boundary(units) });
	}

	cancel(memberId: string): void {
		this.pending.delete(memberId);
	}

	/** 与请求完成在同一事务。输出证明绑定来源、最终尝试、连续环境和实际回放形态。 */
	complete(member: IMember, requestId: number, response: IModelResponse): void {
		const id = member.memberId;
		const proof = this.pending.get(id);
		this.pending.delete(id);
		if (!proof || member.deleted || response.diagnostics?.completed === false || proof.scope !== this.current(member)?.scope) return;
		const attempt = this.db.get<{ n: number }>('SELECT attempt_count AS n FROM model_requests WHERE request_id = ?', requestId)?.n;
		if (!positive(attempt)) return;
		const previous = this.read(id);
		const since = previous?.scope === proof.scope ? previous.since : requestId;
		const { inputTokens: actual, outputTokens: tokens, reasoningTokens } = response.usage ?? {};
		const complete = response.diagnostics?.finalItems == null || response.diagnostics.finalItems === response.output.length;
		const output = complete && positive(tokens) && (reasoningTokens === undefined || reasoningTokens <= tokens) && response.output.length
			&& response.output.every(item => ['reasoning', 'message', 'function_call'].includes(item.type))
			? { tokens, digest: fingerprint(response.output.map(replayOutput)) } : undefined;
		if (output) {
			const signature = this.signature(JSON.stringify([proof.scope, since, requestId, attempt, tokens, output.digest]));
			this.db.run('UPDATE model_requests SET replay_proof = ? WHERE request_id = ?', signature, requestId);
		}
		if (!positive(actual)) return;
		this.save(id, { ...proof, version: ESTIMATE_VERSION, requestId, attempt, since, actual, output });
		this.db.afterCommit(() => this.live.set(id, requestId));
	}

	/** 只在方案应用事务内对照前后两份真实单元。原锚的 A/R0 不变，不从删去部分反推费用。 */
	retain(member: IMember, prefix: readonly object[], tools: readonly object[], before: readonly IUnitShape[], after: readonly IUnitShape[]): void {
		const anchor = this.read(member.memberId);
		if (!anchor || this.current(member)?.scope !== anchor.scope || anchor.fixed !== fixedKey(prefix, tools)) return;
		const prior = covered(anchor, before);
		if (!prior || covered(anchor, after)) return;
		const positions = new Map(prior.map((u, index) => [replayKey(u), { index, digest: u.tokens.digest }]));
		let last = -1;
		const kept: IUnitShape[] = [];
		for (const unit of after) {
			const match = positions.get(replayKey(unit));
			if (!match) continue;
			if (match.index <= last || match.digest !== unit.tokens.digest) return;
			last = match.index;
			kept.push(unit);
		}
		const next = { ...anchor, ...boundary(kept), retained: true };
		if (covered(next, after)) this.save(member.memberId, next);
	}

	private replacements(id: string, anchor: IAnchor, units: readonly IUnitShape[]): Map<number, number> {
		const groups = new Map<number, string>();
		for (const u of units) if (u.kind === 'request' && u.requestId !== null && u.requestId >= anchor.since && u.requestId < anchor.requestId && u.tokens.output) {
			groups.set(u.requestId, u.tokens.output.digest);
		}
		const result = new Map<number, number>();
		if (!groups.size) return result;
		const rows = this.db.all<{ q: number; attempt: number; tokens: number; proof: string }>(`SELECT q.request_id q, q.attempt_count attempt,
			q.output_tokens tokens, q.replay_proof proof FROM model_requests q JOIN runs r USING(run_id)
			WHERE q.request_id IN (SELECT value FROM json_each(?)) AND r.member_id = ? AND q.kind = 'response' AND q.status = 'completed'
			AND q.estimate_version = ? AND q.replay_proof IS NOT NULL AND (q.reasoning_tokens IS NULL OR q.reasoning_tokens <= q.output_tokens)`,
		JSON.stringify([...groups.keys()]), id, ESTIMATE_VERSION);
		for (const { q, attempt, tokens, proof } of rows) {
			if (positive(tokens) && proof === this.signature(JSON.stringify([anchor.scope, anchor.since, q, attempt, tokens, groups.get(q)]))) result.set(q, tokens);
		}
		return result;
	}

	project(member: IMember, prefix: readonly object[], tools: readonly object[], units: readonly IUnitShape[], totals?: IPrefixTotals) {
		const fixed = estimateTokens(prefix) + estimateTokens(tools);
		const fallback = (reason: EstimateReason) => projectInput(fixed, units, undefined, false, reason, totals);
		const anchor = this.read(member.memberId);
		if (!anchor) return fallback('no_report');
		const current = this.current(member);
		if (!current || current.scope !== anchor.scope) return fallback('environment');
		if (fixedKey(prefix, tools) !== anchor.fixed) return fallback('unverified');
		const source = this.db.get<{ tokens: number | null; proof: string | null }>(`SELECT q.output_tokens tokens,
			CASE WHEN q.reasoning_tokens IS NULL OR q.reasoning_tokens <= q.output_tokens THEN q.replay_proof END proof
			FROM model_requests q JOIN runs r USING(run_id)
			WHERE q.request_id = ? AND r.member_id = ? AND q.provider = ? AND q.model = ? AND q.kind = 'response' AND q.status = 'completed'
			AND q.attempt_count = ? AND q.estimate_version = ? AND q.input_tokens = ? AND q.estimated_input_tokens = ?`,
		anchor.requestId, member.memberId, current.provider, current.model, anchor.attempt, ESTIMATE_VERSION, anchor.actual, anchor.raw);
		if (!source) return fallback('unverified');
		const output = anchor.output && source.tokens === anchor.output.tokens && source.proof === this.signature(JSON.stringify([
			anchor.scope, anchor.since, anchor.requestId, anchor.attempt, source.tokens, anchor.output.digest,
		])) ? anchor.output : undefined;
		const prior = covered(anchor, units);
		if (!prior) return fallback('unverified');
		const replacements = anchor.retained || totals ? this.replacements(member.memberId, anchor, prior) : undefined;
		return projectInput(fixed, units, { ...anchor, output, replacements, units: prior.map(u => [replayKey(u), u.tokens.digest]) }, this.live.get(member.memberId) === anchor.requestId, 'no_report', totals);
	}
}
