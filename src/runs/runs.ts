import type { RuntimeLog } from '../common/runtimeLog.ts';
import { compactionInput } from './context.ts';
import { PendingFileOperationError, type MemberFileOperations } from '../members/fileOperations.ts';
import { compactionPrompt } from './compactionPrompt.ts';
import type { EventHub } from '../common/events.ts';
import { errorMessage, invalid } from '../common/errors.ts';
import { clipEnd } from '../common/text.ts';
import type { Database } from '../database/database.ts';
import { DEFAULT_IDLE_COMPACTION, type IIdleCompaction } from '../members/idleCompaction.ts';
import { REASONING_OFF } from '../members/reasoning.ts';
import type { IMember, Members } from '../members/members.ts';
import { cacheKeyFor } from '../models/cacheKey.ts';
import { ModelError, type IModelClient, type IModelResponse, type IModelRequest, type IModelUsage, type ModelOutputStart } from '../models/client.ts';
import type { IModelRef, IResolvedModel, ModelConfig } from '../models/config.ts';
import { decideRetry, diagnosticEvidence, failureSummary, type FailureCategory, type RetryReason } from '../models/failures.ts';
import { RECOVERED_OPTIMIZATION, recoverRequestAttempts, runRetryAfter, type IRequestActivity } from './requestDiagnostics.ts';
import { systemNotice, type IModelOutputItem, type IOptimization, type IOptimizationRequestRecord, type Timeline, type TimelineItem } from '../timeline/timeline.ts';
import type { Resources } from '../resources/resources.ts';
import type { ToolExecutor } from '../tools/executor.ts';
import { CompactionSchedule, OPTIMIZE_RATIO, compactionProgress, type IRounds } from './compaction.ts';
import { ApprovalWaits } from './approvalWaits.ts';
import type { ContextBuilder, ContextUnit, IBuiltContext } from './context.ts';
import { describeContextPreview, type IContextPreview } from './contextPreview.ts';
import { JSON_OBJECT_FORMAT, calibrationRatio, outputText, reasoningText, type ICheckedProposal, type IContextUsage, type IOptimizationRequest, type Optimizer } from './optimizer.ts';
import { estimateTokens } from './tokens.ts';
import type { ContextSnapshots, IContextSnapshot } from './snapshots.ts';
import { readUsageOverview, usageFailedCount, usageGroups, type IUsageOverview, type UsageGranularityInput, type UsageRange } from './usageOverview.ts';

export type { IUsageBucket, IUsageKindGroup, IUsageOverview, IUsageSeriesPoint, IUsageSummary, IUsageWindow, UsageGranularity, UsageGranularityInput, UsageRange } from './usageOverview.ts';

export type RunKind = 'response' | 'optimization';
export type RunStatus = 'running' | 'completed' | 'failed' | 'stopped';

const SDK_STOPPED = '模型服务中止了请求';

export interface IRun extends IRunStats {
	readonly memberId: string;
	readonly status: RunStatus;
	readonly error: string | null;
	readonly endedAt: number | null;
	readonly recoveredOptimization?: true;
	readonly recoveredOptimizationRetries?: number;
	/** 上游要求等候超过上限。null 表示时刻超出可显示范围。 */
	readonly retryAfterAt?: number | null;
	/** 只在等审批的毫秒数，用时是结束减开始再减掉它。见设计文档「运行用时」。 */
	readonly waitedMs: number;
}

/**
 * 一次运行到现在为止的统计：请求次数和 token 合计，进行中的那次也包括在内。
 * 每完成一次请求随活动推给网页端（见 IMemberActivity.run），时间线最后那行「运行中」用它；已结束的运行在运行列表里。
 * 纯压缩运行不推：它没有「运行中」那一行，每次请求的用量在压缩记录里。
 */
export interface IUsageCoverage {
	readonly inputReports: number;
	readonly cachedReports: number;
	readonly outputReports: number;
}

export interface IRunStats extends IUsageCoverage {
	readonly endedRequests: number;
	readonly automaticRetries: number;
	readonly responseRetries: number;
	readonly hasResponseDiagnostics: boolean;
	readonly runId: number;
	readonly kind: RunKind;
	readonly startedAt: number;
	readonly requestCount: number;
	readonly inputTokens: number;
	/** 输入里命中缓存的部分；没有一次请求报告过时是 null。 */
	readonly cachedTokens: number | null;
	readonly outputTokens: number;
}

export interface IContextUsageInfo extends IContextUsage {
	readonly contextWindow: number;
	/** 历史（收到的内容、工具调用、输出、摘要）合计，也就是能压缩的部分。 */
	readonly historyTokens: number;
	/** 现在不能手动压缩的原因；能压缩时是 null。 */
	readonly optimizeProblem: string | null;
}

/** 模型用量合计。token 都是上游返回的真实数字；cachedTokens 是其中命中缓存的那部分输入，没有请求报过缓存时是 0。 */
export interface IUsageTotals extends IUsageCoverage {
	readonly requests: number;
	readonly inputTokens: number;
	readonly cachedTokens: number;
	readonly outputTokens: number;
}

/** 用量怎么分组：按模型，或者按成员。 */
export type UsageGroupBy = 'model' | 'member';

/** 分组之后的一项：按模型时带 provider 和 model，按成员时带 memberId；key 是这一项的标识。 */
export interface IUsageGroup extends IUsageTotals {
	readonly key: string;
	readonly provider?: string;
	readonly model?: string;
	readonly memberId?: string;
}

/** 一段时间的用量：合计、按模型拆开，以及没成功的请求数。 */
export interface IUsage extends IUsageTotals {
	/** 没成功（失败、被停下）的请求数；它们的 token 不计入合计，也多半没有数字。 */
	readonly failedRequests: number;
	readonly since: number | null;
	readonly until: number | null;
	readonly groups: readonly IUsageGroup[];
}

/** 正在执行的工具调用。参数里的长文字截短了，只够前端写一句概括。 */
export interface IActivityCall {
	readonly callId: string;
	readonly name: string;
	readonly args: unknown;
}

/**
 * 正在运行的成员在做什么：model 是在等模型回复（思考或写字），tools 是在执行工具，optimizing 是在整理上下文。
 * output 是请求模型时模型正在输出的那一项：思考、文字，或者工具调用和工具名；还没开始输出、模型服务不说、
 * 不在请求模型时是 null。optimizationRequest 是整理上下文时的第几次请求：第一次的方案不合规或减少量过小、重新请求时是 2，
 * 不在整理上下文时是 null。optimizationRequests 是整理上下文时已经完成的请求，按先后：进行中就能看到每次请求的思考、
 * 输出和不合规的地方，不用等整轮结束；不在整理上下文时是空的。run 是这次运行到现在为止的统计，每次请求完成时更新。
 * since 是这一步开始的时间，开始输出另一项不算换了一步。
 */
export interface IMemberActivity {
	readonly runStartedAt: number;
	readonly phase: 'model' | 'tools' | 'optimizing';
	readonly calls: readonly IActivityCall[];
	readonly output: ModelOutputStart | null;
	readonly request?: IRequestActivity;
	readonly optimizationRequest: 1 | 2 | null;
	readonly optimizationRequests: readonly IOptimizationRequestRecord[];
	readonly run: IRunStats;
	readonly since: number;
}

interface IActiveRun {
	readonly kind: RunKind;
	readonly controller: AbortController;
	readonly approvalWaits: ApprovalWaits;
	done: Promise<void>;
	/** 中止的原因，记进运行。 */
	stopReason?: string;
	sdkStopped?: true;
	/** 只在本次回复确实被整理拦截时，检查整理请求期间新到的唤醒。 */
	blockedThrough?: number;
	/** 是不是缓存过期前整理触发的运行。 */
	readonly fromIdle: boolean;
}

/** 到时间时没有整理的原因。 */
export type IIdleSkipReason = 'off' | 'below' | 'nothing' | 'cooling' | 'paused' | 'model' | 'barrier' | 'missed' | 'late';

/** 缓存过期前整理的机会用掉时的结果：整理了一次（成了、出错或被停止），或者到时间时没有整理、原因是什么。 */
export type IIdleCompactionOutcome =
	| { readonly kind: 'compacted'; readonly status: Exclude<RunStatus, 'running'> | null; readonly error: string | null }
	| { readonly kind: 'skipped'; readonly reason: IIdleSkipReason };

/** 缓存过期前整理现在的状态，给网页端显示用。 */
export interface IIdleCompactionStatus extends IIdleCompaction {
	/** 这次运行之后还有没有机会：运行时启动后成员还没运行过，或机会已经用掉时是 false。 */
	readonly chance: boolean;
	/** 成员从什么时候开始计时（最后一次运行结束的时间，毫秒时间戳）；运行中或没有机会时是 null。 */
	readonly idleSince: number | null;
	/** 机会用掉时的结果；机会还在时是 null。 */
	readonly outcome: IIdleCompactionOutcome | null;
}

/**
 * 一个成员的整理机会：成员运行（空闲整理除外）之后有一次。最后一次运行结束满 K 分钟时要么整理一次、要么作废，
 * 之后要再运行才有。只在内存里：运行时重启后清空。
 */
interface IIdleState {
	chance: boolean;
	/** 计时用的设置；设置变了（开关、K、M）时和成员现在的对一下。 */
	settings: IIdleCompaction;
	/** 最后一次运行结束的时间（K 从这里起算）；运行中或没有机会时是 undefined。 */
	idleSince: number | undefined;
	outcome: IIdleCompactionOutcome | undefined;
}

const RUN_AGGREGATES = `COUNT(request.request_id) AS requestCount, COUNT(request.ended_at) AS endedRequests,
	COALESCE(SUM(request.input_tokens), 0) AS inputTokens, SUM(request.cached_tokens) AS cachedTokens,
	COALESCE(SUM(request.output_tokens), 0) AS outputTokens,
	COUNT(request.input_tokens) AS inputReports, COUNT(request.cached_tokens) AS cachedReports, COUNT(request.output_tokens) AS outputReports,
	COALESCE(SUM(MAX(0, request.attempt_count - 1)), 0) AS automaticRetries,
	COALESCE(SUM(MAX(0, request.attempt_count - 1)) FILTER (WHERE request.kind = 'response'), 0) AS responseRetries,
	COUNT(*) FILTER (WHERE request.kind = 'response' AND (request.status IN ('failed', 'stopped') OR request.attempt_count > 1)) AS responseDiagnostics,
	COUNT(*) FILTER (WHERE request.status IN ('failed', 'stopped') AND request.attempt_count IS NULL) AS legacyFailures`;
type RunAggregates = Omit<IRunStats, 'runId' | 'kind' | 'startedAt' | 'hasResponseDiagnostics'> & { responseDiagnostics: number; legacyFailures: number };

function runTotals<T extends RunAggregates>({ responseDiagnostics, legacyFailures: _, ...totals }: T) {
	return { ...totals, hasResponseDiagnostics: responseDiagnostics > 0 };
}

/** 模型什么都没返回时代它记下的一条空文字。 */
const EMPTY_REPLY: IModelOutputItem = { type: 'message', role: 'assistant', content: [] };
/** 一轮里的工具调用同时执行，最多这么多个。 */
const MAX_CONCURRENT_CALLS = 8;
/** models.json 没写 contextWindow 时按这个算。 */
const DEFAULT_CONTEXT_WINDOW = 128_000;
/**
 * 没看过的内容攒到上下文长度的这个比例时，不管是不是会唤醒的内容都开始运行：
 * 没看过的内容不能压缩，再攒下去就放不下了；这个比例以内，看过的旧内容压缩以后，新内容连同规则、工具定义还放得下。
 */
const BACKLOG_RATIO = 0.3;
/**
 * 请求前没看过的内容超过上下文长度的这个比例，从最早的开始拿出上下文。比唤醒的三成高，
 * 接住唤醒到请求之间新来的内容；拿完以后加上规则、工具定义和压缩后的旧内容，仍低于压缩的七成。
 */
const OMIT_RATIO = 0.45;
/** 历史满这么多才能手动压缩，太少时压缩没有意义；上下文长度的 MANUAL_MIN_RATIO 更小时按它算。 */
const MANUAL_MIN_HISTORY = 48_000;
const MANUAL_MIN_RATIO = 0.6;
/** 缓存过期前整理：每隔这么久看一次有没有成员停下来够久了。 */
const IDLE_CHECK_INTERVAL_MS = 60 * 1000;
/**
 * 到 K 分钟后的检查最多可以晚这么久（两次检查的间隔）：再晚说明中间的检查没做（电脑睡眠、挂起），
 * 这时上游的缓存早过期了，不再补做。
 */
const IDLE_CHECK_GRACE_MS = 2 * IDLE_CHECK_INTERVAL_MS;
/** 推送正在做什么时，参数里的文字最多留这么长。 */
const ACTIVITY_TEXT_LIMIT = 200;
/** 更新重启确认的有效期：用户在这个时间内决定稍后或立即重启。 */
const RESTART_BARRIER_MS = 5 * 60 * 1000;

/**
 * 运行：成员被唤醒后，反复「请求模型 → 执行工具」，直到某一轮模型没有调用工具。
 * 每个成员同时只有一次运行（单独的压缩也算一次运行）；运行中收到的新消息在下一次请求模型时一并带上。
 */
export class Runs {
	private readonly db: Database;
	private readonly events: EventHub;
	private readonly members: Members;
	private readonly timeline: Timeline;
	private readonly context: ContextBuilder;
	private readonly optimizer: Optimizer;
	private readonly executor: ToolExecutor;
	private readonly snapshots: ContextSnapshots;
	private readonly models: ModelConfig;
	private readonly client: IModelClient;
	private readonly resources: Resources;
	/** 算 prompt_cache_key 用的盐：同一个数据目录恒定，不同数据目录不同。 */
	private readonly cacheSalt: string;
	private readonly active = new Map<string, IActiveRun>();
	private readonly compaction: CompactionSchedule;
	/** 拒绝了 json_schema 的模型（供应商 ID 和模型名）：压缩直接用 json_object。只记在内存里，重启后再试。 */
	private readonly jsonSchemaRejected = new Set<string>();
	private readonly activities = new Map<string, IMemberActivity>();
	/** 每个成员没看过的内容估算的 token，以及算到了哪一条。看到的位置变了就重算。 */
	private readonly backlogs = new Map<string, { seenThrough: number; throughItemId: number; tokens: number }>();
	private started = false;
	private unsubscribe: (() => void) | undefined;
	/** 更新重启确认期间暂停开始新的运行；已经开始的运行和后台任务继续跑完。 */
	private restartBarrier: { readonly snapshotId: string; readonly expiresAt: number; readonly timer: NodeJS.Timeout } | undefined;
	/** 缓存过期前整理：每个成员的整理机会。只在内存里，运行时重启后清空：重启后成员要先运行一次才有机会。 */
	private readonly idleStates = new Map<string, IIdleState>();
	private idleTimer: NodeJS.Timeout | undefined;
	/** 整理和冷却计时共用一个时钟，测试里可以拨。 */
	private readonly now: () => number;

	private readonly memberFiles: MemberFileOperations | undefined;
	private readonly log: RuntimeLog | undefined;

	constructor(
		db: Database, events: EventHub, members: Members, timeline: Timeline, context: ContextBuilder, optimizer: Optimizer,
		executor: ToolExecutor, snapshots: ContextSnapshots, models: ModelConfig, client: IModelClient, resources: Resources, cacheSalt: string,
		now: () => number = Date.now, memberFiles?: MemberFileOperations, log?: RuntimeLog,
	) {
		this.db = db;
		this.events = events;
		this.members = members;
		this.timeline = timeline;
		this.context = context;
		this.optimizer = optimizer;
		this.executor = executor;
		this.snapshots = snapshots;
		this.models = models;
		this.client = client;
		this.resources = resources;
		this.cacheSalt = cacheSalt;
		this.now = now;
		this.memberFiles = memberFiles;
		this.log = log;
		this.compaction = new CompactionSchedule(db, events, now, memberId => this.reminder(memberId));
	}

	/** 开始调度：先处理启动前留下的唤醒，之后每当时间线有新内容就检查是否要开始运行。 */
	start(): void {
		if (this.started) return;
		const now = Date.now();
		const recovered = this.db.transaction(() => {
			recoverRequestAttempts(this.db);
			const requests = this.db.run(`UPDATE model_requests SET status = 'stopped', retry_reason = 'runtime_interrupted', error = '运行时退出时中断', ended_at = ? WHERE status = 'running'`, now).changes;
			const runs = this.db.run(`UPDATE runs SET status = 'stopped', error = '运行时退出时中断', ended_at = ? WHERE status = 'running'`, now).changes;
			return { runs, requests };
		});
		if (recovered.runs || recovered.requests) this.log?.write('database.recovered', recovered);
		this.executor.recover();
		// 上次运行的进程被强杀时，可能只写下了工具调用、没来得及写结果。补齐之后才唤醒成员，保证调用和结果一一对应。
		this.timeline.repairUnseenToolResults();
		this.timeline.wakeCompleteToolRounds();
		const members = this.members.list();
		for (const member of members) if (member.type === 'ai' && !member.deleted) this.compaction.restore(member.memberId);
		this.started = true;
		this.unsubscribe = this.events.subscribe(item => {
			if (item.event.type === 'timeline.appended') this.reminder(item.event.memberId);
			// 开关、K、M 改了：计时已经超过新的 K 的，机会作废。
			else if (item.event.type === 'member.changed') this.noteSettings(item.event.memberId);
		});
		// 后台自动跑的检查不能因为一次出错就让整个运行时退出：记下来，下次检查照常。
		this.idleTimer = setInterval(() => {
			try {
				this.checkIdleCompaction();
			} catch (error) {
				console.error('检查缓存过期前整理失败：', error);
			}
		}, IDLE_CHECK_INTERVAL_MS);
		this.idleTimer.unref();
		for (const member of members) this.reminder(member.memberId);
	}

	/** 彻底删除成员时释放上下文和调度状态。 */
	forget(memberId: string): void {
		this.snapshots.forget(memberId);
		this.context.forget(memberId);
		this.optimizer.forget(memberId);
		this.backlogs.delete(memberId);
		this.idleStates.delete(memberId);
		this.compaction.remove(memberId);
	}

	/** 中止所有运行并等它们结束。 */
	async shutdown(): Promise<void> {
		this.started = false;
		this.clearRestartBarrier();
		this.unsubscribe?.();
		clearInterval(this.idleTimer);
		this.idleTimer = undefined;
		this.idleStates.clear();
		this.compaction.close();
		for (const run of this.active.values()) this.abort(run, '运行时退出');
		await this.idle();
		// 正常退出前也补一次：不把缺结果留给下次启动。
		this.timeline.repairUnseenToolResults();
	}

	/**
	 * 更新重启确认开始：暂停开始新的运行，返回这次确认的有效期。
	 * 已经开始的运行和后台任务不受影响；收到的消息照常入队。重复调用会作废上一次的确认。
	 */
	beginRestartBarrier(snapshotId: string, ttlMs = RESTART_BARRIER_MS): number {
		this.clearRestartBarrier();
		const expiresAt = Date.now() + ttlMs;
		const timer = setTimeout(() => {
			if (this.restartBarrier?.snapshotId !== snapshotId) return;
			this.restartBarrier = undefined;
			this.resumeAfterRestartBarrier();
		}, ttlMs);
		timer.unref();
		this.restartBarrier = { snapshotId, expiresAt, timer };
		return expiresAt;
	}

	/** 用户选了「稍后」，恢复被屏障暂停的运行。 */
	cancelRestartBarrier(): void {
		if (!this.restartBarrier) return;
		this.clearRestartBarrier();
		this.resumeAfterRestartBarrier();
	}

	/** 用户确认立即重启：这次快照还在有效期内时返回 true。 */
	confirmRestartBarrier(snapshotId: string): boolean {
		const barrier = this.restartBarrier;
		if (!barrier || barrier.snapshotId !== snapshotId) return false;
		if (barrier.expiresAt <= Date.now()) {
			this.cancelRestartBarrier();
			return false;
		}
		return true;
	}

	private clearRestartBarrier(): void {
		if (!this.restartBarrier) return;
		clearTimeout(this.restartBarrier.timer);
		this.restartBarrier = undefined;
	}

	private resumeAfterRestartBarrier(): void {
		for (const member of this.members.list()) {
			if (member.type === 'ai' && !member.deleted && !member.paused) this.reminder(member.memberId);
		}
	}

	/** 等到没有正在进行的运行（包括结束后接着开始的运行）。 */
	async idle(): Promise<void> {
		while (this.active.size > 0) await Promise.all([...this.active.values()].map(run => run.done));
	}

	isRunning(memberId: string): boolean {
		return this.active.has(memberId);
	}

	/** 成员是不是正在做缓存过期前整理。这种运行不处理内容：后台任务在这期间结束时，结果照样算把成员叫起来的那一次。 */
	isIdleCompacting(memberId: string): boolean {
		return this.active.get(memberId)?.fromIdle === true;
	}

	/** 正在运行的那次是什么（回复 / 整理上下文）；没在运行时是 undefined。 */
	activeKind(memberId: string): RunKind | undefined {
		return this.active.get(memberId)?.kind;
	}

	/** 正在运行的成员在做什么；没在运行时是 undefined。 */
	activity(memberId: string): IMemberActivity | undefined {
		return this.activities.get(memberId);
	}

	/** 暂停：中止正在进行的运行，之后照常收消息但不开始运行。 */
	pause(memberId: string): IMember {
		const member = this.members.setPaused(memberId, true);
		const run = this.active.get(memberId);
		if (run) this.abort(run, '已暂停');
		return member;
	}

	/** 中止成员正在进行的运行（成员被删除时），等它结束。 */
	async stop(memberId: string): Promise<void> {
		const run = this.active.get(memberId);
		if (!run) return;
		this.abort(run, '成员被删除');
		await run.done.catch(() => undefined);
	}

	/** 中止时带上原因：工具把中止写进结果时（如脚本、MCP 工具），写的是这句话。 */
	private abort(run: IActiveRun, reason: string): void {
		run.stopReason ??= reason;
		run.controller.abort(new Error('运行已停止'));
	}

	/** 有没有要处理的内容：没看过的、会唤醒它的内容，或者没看过的内容攒到了上下文长度的三成。 */
	hasPendingWake(memberId: string): boolean {
		if (this.timeline.hasPendingWake(memberId)) return true;
		const member = this.members.get(memberId);
		return !!member && member.type === 'ai' && this.unseenTokens(memberId) >= this.contextWindow(member) * BACKLOG_RATIO;
	}

	/** 成员恢复后：有要处理的内容就开始运行。 */
	wake(memberId: string): void {
		if (this.started) this.compaction.restore(memberId);
		this.reminder(memberId);
	}

	/** 恢复暂停：有要处理的内容，或者暂停时停在了工具结果上，就开始运行。 */
	resume(memberId: string): IMember {
		const member = this.members.setPaused(memberId, false);
		this.reminder(memberId, true);
		return member;
	}

	/** 出错停止后重新处理：有要处理的内容，或者停在了工具结果上，就开始运行。出错的运行不会自动重来。 */
	retry(memberId: string): void {
		this.memberFiles?.assertReady(memberId);
		this.members.requireAi(memberId);
		if (!this.started) throw invalid('运行时尚未开始调度');
		if (this.cooldown(memberId)?.blocksReplies) throw invalid('上下文整理冷却中，请等待冷却结束或手动整理上下文');
		this.reminder(memberId, true);
	}

	/** 最近一次整理进入的冷却，独立于成员的工作状态。 */
	cooldown(memberId: string): { until: number; blocksReplies: boolean } | undefined {
		const until = this.compaction.until(memberId);
		return until ? { until, blocksReplies: !!this.compaction.get(memberId).blocksReplies } : undefined;
	}

	/**
	 * 最近一次回复运行没正常结束、要用户处理时的状态和原因，点重试接着运行：failed 是出错停止；interrupted 是停在了工具结果上
	 * （如运行时退出时中断）。没有（或之后又成功运行过）时为 undefined。
	 */
	stopReason(memberId: string): { readonly status: 'failed' | 'interrupted'; readonly error: string; readonly retryAfterAt?: number | null } | undefined {
		const last = this.db.get<{ status: RunStatus; error: string | null; legacy: number; runId: number }>(`
			SELECT status, error, run.run_id AS runId, EXISTS (SELECT 1 FROM model_requests request WHERE request.run_id = run.run_id
				AND request.status = 'failed' AND request.attempt_count IS NULL) AS legacy
			FROM runs run WHERE member_id = ? AND kind = 'response' AND status <> 'running' ORDER BY run_id DESC LIMIT 1
		`, memberId);
		if (last?.status === 'failed') {
			const retryAfterAt = runRetryAfter(this.db, last.runId);
			return { status: 'failed', error: last.legacy ? '旧版本记录的模型请求失败' : last.error ?? '运行出错',
				...(retryAfterAt !== undefined && { retryAfterAt }) };
		}
		return last?.status === 'stopped' && (last.error === SDK_STOPPED || this.stoppedOnToolResults(memberId)) ? { status: 'interrupted', error: last.error ?? '运行已停止' } : undefined;
	}

	/**
	 * 模型用量：合计 model_requests 里上游返回的 token，可以只看某个成员、某段时间（毫秒时间戳，含 started_at 在 [since, until) 里的请求）。
	 * 失败的请求单独计数，token 不计入合计。
	 */
	usage(query: { memberId?: string; since?: number; until?: number; groupBy?: UsageGroupBy } = {}): IUsage {
		const groupBy = query.groupBy ?? 'model';
		const groups = usageGroups(this.db, groupBy, query.memberId, query.since, query.until);
		const totals = groups.reduce(
			(sum, item) => ({
				requests: sum.requests + item.requests, inputTokens: sum.inputTokens + item.inputTokens,
				cachedTokens: sum.cachedTokens + item.cachedTokens, outputTokens: sum.outputTokens + item.outputTokens,
				inputReports: sum.inputReports + item.inputReports, cachedReports: sum.cachedReports + item.cachedReports, outputReports: sum.outputReports + item.outputReports,
			}),
			{ requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0 },
		);
		return {
			...totals, failedRequests: usageFailedCount(this.db, query.memberId, query.since, query.until),
			since: query.since ?? null, until: query.until ?? null, groups,
		};
	}

	/** 用量看板：当前/上一周期合计、按请求类型拆分、模型/成员排行和连续分桶趋势，都在同一个读取快照里取。 */
	usageOverview(query: { range: UsageRange; timeZone: string; granularity?: UsageGranularityInput }): IUsageOverview {
		return this.db.readTransaction(reader => readUsageOverview(reader, query, this.now()));
	}

	/** 缓存过期前整理现在的状态：设置、还有没有机会、从什么时候开始计时（最后一次运行结束的时间）、机会用掉时的结果。 */
	idleCompaction(memberId: string): IIdleCompactionStatus {
		const member = this.members.requireAi(memberId);
		const state = this.idleStates.get(memberId);
		// 开始计时的时间没记下时（刚结束运行）按现在算，只用于显示。后台任务在跑时照常计时。
		const idleSince = state?.chance && !this.active.has(memberId) ? state.idleSince ?? this.now() : null;
		return { ...member.idleCompaction, chance: state?.chance ?? false, idleSince, outcome: state?.outcome ?? null };
	}

	/**
	 * 缓存过期前整理：每个有机会的成员最后一次运行结束满 K 分钟时看一眼，到阈值就整理一次；没开开关、没到阈值，这次机会就作废。
	 * 之后无论过多久都不再整理，除非成员又运行了一次。每分钟自动跑一次；测试里手动调。
	 */
	checkIdleCompaction(): void {
		if (!this.started) return;
		const now = this.now();
		for (const [memberId, state] of [...this.idleStates]) {
			const member = this.members.get(memberId);
			if (!member || member.type !== 'ai' || member.deleted) {
				this.idleStates.delete(memberId);
				continue;
			}
			if (this.memberFiles?.isBlocked(memberId) || !state.chance || !this.refreshIdle(memberId, state, now)) continue;
			const idleMs = now - state.idleSince!;
			const limit = state.settings.idleMinutes * 60_000;
			if (idleMs < limit) continue;
			// 到时间先看条件：本来就不整理的按原因记；条件都满足、但发现时已经晚了太多（中间漏了检查：电脑睡眠、挂起），
			// 缓存早过期了，不补做。
			const reason = this.idleSkipReason(member, state.settings)
				?? (idleMs >= limit + IDLE_CHECK_GRACE_MS ? 'missed' : undefined);
			if (reason) {
				this.spend(memberId, { kind: 'skipped', reason });
			} else {
				// 先把机会用掉再开始：整理成功、出错、被停止，或者运行时中途退出，都不会再试。
				this.spend(memberId, { kind: 'compacted', status: null, error: null });
				this.launch(memberId, 'optimization', (runId, signal) => this.optimizeWhenIdle(memberId, runId, signal), true);
			}
		}
	}

	/**
	 * 成员现在算不算空闲、记下从什么时候开始计时。上游的缓存从最后一次模型请求开始变旧，所以只看有没有运行
	 * （运行中、等审批、整理都算）：后台任务在跑不影响计时，否则等一个跑得久的任务会让整理拖到缓存过期之后。
	 *
	 * 代价：任务比 K 久时整理会在任务还没结束时进行；任务随后唤醒了成员，成员是在整理后的上下文上运行的。
	 */
	private refreshIdle(memberId: string, state: IIdleState, now: number): boolean {
		if (this.active.has(memberId)) {
			state.idleSince = undefined;
			return false;
		}
		state.idleSince ??= now;
		return true;
	}

	/** 运行结束时调用：有机会的成员重新记下开始计时的时间。 */
	private noteIdle(memberId: string): void {
		const state = this.idleStates.get(memberId);
		if (state?.chance) this.refreshIdle(memberId, state, this.now());
	}

	/**
	 * 成员的缓存过期前整理设置变了：记下新的。计时已经达到新的 K 时这次机会作废，不再整理：
	 * 超过 K 分钟后才打开开关、调阈值或调小 K，都不会触发整理；把 K 调大则按新的 K 接着等。
	 */
	private noteSettings(memberId: string): void {
		const state = this.idleStates.get(memberId);
		const member = this.members.get(memberId);
		if (!member || member.deleted) {
			this.compaction.remove(memberId);
			return;
		}
		if (member.type !== 'ai') return;
		this.compaction.restore(memberId);
		if (!state) return;
		const previous = state.settings;
		const settings = member.idleCompaction;
		if (settings.enabled === previous.enabled && settings.tokens === previous.tokens && settings.idleMinutes === previous.idleMinutes) return;
		state.settings = settings;
		if (!state.chance || state.idleSince === undefined || this.now() - state.idleSince < settings.idleMinutes * 60_000) return;
		// 打开开关、调小 K 才作废的记「已超过 K 分钟」；只改了别的（关掉开关、调阈值）按当时的原因记，它们本来也不整理。
		const opened = settings.enabled && !previous.enabled;
		const shortened = settings.idleMinutes < previous.idleMinutes;
		this.spend(memberId, { kind: 'skipped', reason: opened || shortened ? 'late' : this.idleSkipReason(member, settings) ?? 'late' });
	}

	/** 机会用掉：不管整理了还是没整理，都不再有下一次。 */
	private spend(memberId: string, outcome: IIdleCompactionOutcome): void {
		const state = this.idleStates.get(memberId);
		if (!state) return;
		this.idleStates.set(memberId, { ...state, chance: false, idleSince: undefined, outcome });
		this.events.emit({ type: 'idleCompaction.changed', memberId });
	}

	/** 计时满 K 分钟时为什么不整理；可以整理时是 undefined。 */
	private idleSkipReason(member: IMember, settings: IIdleCompaction): IIdleSkipReason | undefined {
		if (!settings.enabled) return 'off';
		if (member.paused) return 'paused';
		if (this.restartBarrier) return 'barrier';
		if (this.compaction.until(member.memberId)) return 'cooling';
		let model: IResolvedModel;
		try {
			model = this.models.resolve(member.model);
		} catch {
			return 'model';
		}
		const units = this.context.unitInfos(member.memberId);
		if (this.optimizer.inputTokens(member, this.context.prefix(member), units) < settings.tokens) return 'below';
		if (!this.optimizer.canOptimize(member.memberId, windowOf(model), units)) return 'nothing';
		return undefined;
	}

	/** 手动压缩一轮。运行中、历史太少、全是最近的内容时拒绝。 */
	optimize(memberId: string): void {
		this.memberFiles?.assertReady(memberId);
		const problem = this.contextUsage(memberId).optimizeProblem;
		if (problem) throw invalid(problem);
		if (!this.started) throw invalid('运行时尚未开始调度');
		this.launch(memberId, 'optimization', (runId, signal) => this.optimizeManually(memberId, runId, signal));
	}

	/**
	 * 现在如果请求一次，会发给上游的上下文。和正常请求前一样拼上下文和工具，
	 * 但不建 model_requests、不写时间线、不调用上游；只用于网页端排查。
	 * 沙箱还在检查时和请求前一样先等检查完。复用请求前的快照决策，并模拟即将追加的说明及编号。
	 * 缺少快照时临时构建，已有快照时按当前输入检查需要刷新的块。所有预览结果都留在内存里。
	 */
	async contextPreview(memberId: string): Promise<IContextPreview> {
		await this.snapshots.waitForSandbox();
		const member = this.members.requireAi(memberId);
		// 预览只拼上下文，不请求模型：模型配置不可用时也照常返回；model 和 prompt_cache_key 仍按成员保留。
		let model: IResolvedModel | undefined;
		try {
			model = this.models.resolve(member.model);
		} catch {
			model = undefined;
		}
		const snapshot = this.snapshots.current(member);
		const prefix = this.context.prefix(member, snapshot);
		const base = this.context.build(memberId);
		const built = { ...base, units: [...base.units, ...this.context.previewNotices(memberId, snapshot)] };
		const input = this.context.input(prefix, built);
		const kinds = this.context.inputKinds(built);
		if (kinds.length !== input.length) throw new Error(`上下文预览的输入类型数量不一致：${kinds.length} 个类型，${input.length} 项输入`);
		// 正常请求会按当前模型能不能看图处理图片。预览用同一套判定，但只写成占位：不读图片内容、不产生 base64。
		const previewInput = this.resources.describe(input, model?.entry.vision);
		// 占位只影响页面上的展示；token 估算仍用原始上下文，和上下文用量同一口径。
		const entries = previewInput.map((value, index) => ({ value, kind: kinds[index] ?? 'other', estimateValue: input[index]! }));
		// 模型配置不可用不影响这份快照；model 和 prompt_cache_key 照样保留。
		const requestBase = model ? this.requestBase(member, model) : {
			connection: { baseUrl: '', apiKey: '' }, model: member.model?.model ?? '', reasoningEffort: this.effectiveReasoning(member, this.models.defaultReasoning()),
			promptCacheKey: cacheKeyFor(this.cacheSalt, member.memberId),
		};
		// 校准值走上下文用量的同一条路（和成员页的环同一个数），不是只在整份估算上乘个比值。
		const measured = this.optimizer.measured(member, prefix, built.units, snapshot.tools);
		return describeContextPreview(memberId, member.name, Date.now(), requestBase, entries, snapshot.tools, measured);
	}

	/** 上下文用量，以及现在能不能手动压缩。 */
	contextUsage(memberId: string): IContextUsageInfo {
		const member = this.members.requireAi(memberId);
		const contextWindow = this.contextWindow(member);
		// 用量和能不能压缩看的是同一份上下文：只要每个单元的估算，不拼输入（见 ContextBuilder.unitInfos）。
		const snapshot = this.snapshots.current(member);
		const units = [...this.context.unitInfos(memberId), ...this.context.previewNotices(memberId, snapshot)];
		const usage = this.optimizer.usage(member, this.context.prefix(member, snapshot), units, snapshot);
		const { incoming, toolCalls, outputs, summaries } = usage.categories;
		const historyTokens = incoming + toolCalls + outputs + summaries;
		const minHistory = Math.min(MANUAL_MIN_HISTORY, Math.floor(contextWindow * MANUAL_MIN_RATIO));
		const optimizeProblem = this.active.has(memberId) ? '正在运行，请在运行结束后再压缩'
			: historyTokens < minHistory ? `历史内容 ${kilo(historyTokens)}，达到 ${kilo(minHistory)} 后才能压缩`
				: !this.optimizer.canOptimize(memberId, contextWindow, units) ? '均为最近的内容，无法压缩' : null;
		return { contextWindow, ...usage, historyTokens, optimizeProblem };
	}

	/**
	 * 最近的运行。给了 endedAfter（毫秒）时只返回在这之后（含）结束的，进行中的不返回：
	 * 网页端按时间线已加载的第一条内容取，运行不可能在第一条内容之前结束；进行中的那次由活动推送（见 IMemberActivity.run）。
	 */
	list(memberId: string, limit = 50, endedAfter?: number): IRun[] {
		const ended = endedAfter === undefined ? '' : ' AND run.ended_at IS NOT NULL AND run.ended_at >= ?';
		return this.db.all<RunAggregates & {
			runId: number; memberId: string; kind: RunKind; status: RunStatus; error: string | null; recoveredOptimizationCount: number; recoveredOptimizationRetries: number; lastWaitTooLong: number; retryAfterAt: number | null;
			startedAt: number; endedAt: number | null; waitedMs: number;
		}>(`
			SELECT run.run_id AS runId, run.member_id AS memberId, run.kind, run.status, run.error,
				run.started_at AS startedAt, run.ended_at AS endedAt, run.waited_ms AS waitedMs, ${RUN_AGGREGATES},
				COUNT(*) FILTER (WHERE ${RECOVERED_OPTIMIZATION}) AS recoveredOptimizationCount,
				COALESCE(SUM(request.attempt_count - 1) FILTER (WHERE ${RECOVERED_OPTIMIZATION}), 0) AS recoveredOptimizationRetries,
				COALESCE((SELECT retry_reason = 'wait_too_long' FROM model_requests WHERE run_id = run.run_id ORDER BY request_id DESC LIMIT 1), 0) AS lastWaitTooLong,
				(SELECT retry_after_at FROM model_requests WHERE run_id = run.run_id ORDER BY request_id DESC LIMIT 1) AS retryAfterAt
			FROM (SELECT * FROM runs run WHERE run.member_id = ?${ended} ORDER BY run.run_id DESC LIMIT ?) run
			LEFT JOIN model_requests request ON request.run_id = run.run_id
			GROUP BY run.run_id ORDER BY run.run_id DESC
		`, memberId, ...(endedAfter === undefined ? [] : [endedAfter]), Math.min(Math.max(limit, 1), 200)).map(({ recoveredOptimizationCount, recoveredOptimizationRetries, lastWaitTooLong, retryAfterAt, ...row }) => ({
			...runTotals(row),
			...(recoveredOptimizationCount > 0 && { recoveredOptimization: true as const, recoveredOptimizationRetries }),
			...(lastWaitTooLong && row.status === 'failed' && { retryAfterAt }),
			...(row.legacyFailures && row.status === 'failed' && { error: '旧版本记录的模型请求失败' }),
		}));
	}

	/** continueStopped：用户恢复、重试时，停在了工具结果上也开始运行，不需要新内容。 */
	private reminder(memberId: string, continueStopped = false): void {
		if (!this.started || this.restartBarrier || this.active.has(memberId) || this.memberFiles?.isBlocked(memberId)) return;
		const member = this.members.get(memberId);
		if (!member || member.type !== 'ai' || member.deleted || member.paused) return;
		const state = this.compaction.get(memberId);
		const cooling = this.compaction.until(memberId);
		if (cooling && state.blocksReplies) return;
		if (!this.hasPendingWake(memberId) && !(continueStopped && this.stoppedOnToolResults(memberId))) return;
		// 低占用时失败的手动/空闲整理只冷却自动整理，输入后来涨到七成也要等到期。
		if (cooling && this.optimizer.inputTokens(member, this.context.prefix(member)) >= this.contextWindow(member) * OPTIMIZE_RATIO) {
			this.compaction.defer(memberId);
			return;
		}
		const blocked = state.blockedThrough && state.blockedThrough > this.seenThrough(memberId) ? state.blockedThrough : undefined;
		// 独立整理触发冷却时可能没有被拦的回复，冷却期间新积压的工作同样只有一次恢复机会。
		const expired = state.until && !cooling && !state.recovered && (blocked || this.timeline.hasWakeBefore(memberId, state.until));
		// 旧唤醒在模型看到之前一直存在，不能让一条计划说明、静默消息或重启重放出错的运行。
		if (blocked && !continueStopped && !expired && !this.timeline.hasPendingWake(memberId, blocked)) return;
		if (expired) this.compaction.claim(memberId, this.timeline.latestItemId(memberId));
		this.launch(memberId, 'response', (runId, signal) => this.respond(memberId, runId, signal));
	}

	/**
	 * 开始一次运行。结束后：正常结束的回复运行，如果又来了会唤醒的内容就接着运行，否则输入到了七成就马上压缩，
	 * 下次被唤醒时不用先等；失败的回复运行不自动重来；压缩运行结束后检查有没有要处理的唤醒。
	 */
	private launch(memberId: string, kind: RunKind, body: (runId: number, signal: AbortSignal) => Promise<void>, fromIdle = false): void {
		if (this.restartBarrier) return;
		const run: IActiveRun = { kind, controller: new AbortController(), approvalWaits: new ApprovalWaits(), done: Promise.resolve(), fromIdle };
		this.active.set(memberId, run);
		// 空闲整理以外的运行都给成员一次新的整理机会；它自己不给，否则没压到阈值以下时会每 K 分钟整理一次。
		if (!fromIdle) this.idleStates.set(memberId, { chance: true, settings: this.members.get(memberId)?.idleCompaction ?? DEFAULT_IDLE_COMPACTION, idleSince: undefined, outcome: undefined });
		run.done = this.execute(memberId, kind, run, body).then(({ status, error }) => {
			this.active.delete(memberId);
			this.noteIdle(memberId);
			// 空闲整理结束时把结果记进机会里：成功、出错、被停止都不再整理。
			const state = this.idleStates.get(memberId);
			if (fromIdle && state?.outcome?.kind === 'compacted') {
				this.idleStates.set(memberId, { ...state, outcome: { ...state.outcome, status, error } });
				this.events.emit({ type: 'idleCompaction.changed', memberId });
			}
			if (!this.started) return;
			if (kind === 'optimization') {
				if (!run.sdkStopped) this.reminder(memberId);
			} else if (status === 'stopped' && !run.sdkStopped) {
				// 暂停后收尾期间就恢复了：恢复时它还在运行，没接着运行，这里再看一次。仍在暂停、被删除时 reminder 不运行。
				this.reminder(memberId, true);
			} else if (status === 'failed') {
				// 整理过程中又有新唤醒，旧的待办由 reminder 里记下的位置挡住。
				if (run.blockedThrough && this.timeline.hasPendingWake(memberId, run.blockedThrough)) this.reminder(memberId);
			} else if (status === 'completed') {
				if (this.hasPendingWake(memberId)) {
					this.reminder(memberId);
				} else if (this.shouldOptimizeAfterRun(memberId)) {
					this.launch(memberId, 'optimization', async (runId, signal) => { await this.optimizeRounds(runId, memberId, signal, 'after_run'); });
				}
			}
		});
	}

	private async execute(memberId: string, kind: RunKind, run: IActiveRun, body: (runId: number, signal: AbortSignal) => Promise<void>): Promise<{ status: Exclude<RunStatus, 'running'>; error: string | null }> {
		await Promise.resolve();
		// 运行和活动写的是同一个开始时间：运行中那一行算出来的用时，和结束后那一行对得上。
		const startedAt = Date.now();
		const runId = this.db.transaction(() => {
			const id = this.db.run(`INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, ?, 'running', ?)`, memberId, kind, startedAt).lastId;
			this.events.emit({ type: 'run.changed', memberId, runId: id });
			return id;
		});
		this.setActivity(memberId, {
			runStartedAt: startedAt, phase: kind === 'optimization' ? 'optimizing' : 'model', calls: [], output: null, optimizationRequest: null, optimizationRequests: [],
			run: this.runStats(runId, kind, startedAt), since: startedAt,
		});
		let status: Exclude<RunStatus, 'running'> = 'completed';
		let error: string | null = null;
		try {
			await body(runId, run.controller.signal);
		} catch (caught) {
			if (run.controller.signal.aborted) {
				status = 'stopped';
				error = run.stopReason ?? '已暂停';
			} else {
				status = 'failed';
				if (!(caught instanceof ModelError)) console.error(caught);
				error = errorText(caught);
			}
		}
		this.setActivity(memberId, undefined);
		this.db.transaction(() => {
			this.db.run('UPDATE runs SET status = ?, error = ?, waited_ms = ?, ended_at = ? WHERE run_id = ?', status, error, run.approvalWaits.waitedMs(), Date.now(), runId);
			this.events.emit({ type: 'run.changed', memberId, runId });
		});
		return { status, error };
	}

	/** 回复运行的主体。 */
	private async respond(memberId: string, runId: number, signal: AbortSignal): Promise<void> {
		const { approvalWaits } = this.active.get(memberId)!;
		// 用户审批时选了「本次运行中允许此工具」的工具，这次运行里不再审批。
		const runAllowed = new Set<string>();
		while (true) {
			// 每次请求重新读成员：改了模型从下一次请求开始用新的，运行中途也一样。
			const { member, model, built, prefix, tools } = await this.optimizeRounds(runId, memberId, signal, 'before_request');
			signal.throwIfAborted();
			const { seenThroughItemId } = built;
			const input = this.context.input(prefix, built);
			const estimated = this.optimizer.estimate(member, prefix, built.units, tools);
			const images = { count: 0, base64Bytes: 0 };
			// 记下这次输入的估算，请求结束后和模型报告的实际输入一起作为校准的锚点（见 Optimizer.noteRequestStart）。
			this.optimizer.noteRequestStart(memberId, { provider: model.provider.id, model: model.entry.model }, estimated);
			this.changeActivity(memberId, { phase: 'model', calls: [] });
			// 这次请求看到的收到的内容在上下文里排在它前面（运行时设计第 5 部分「上下文里的先后」）。拼完以后才到的留到下一次请求。
			const requestId = this.insertRequest(runId, 'response', model, seenThroughItemId, estimated);
			const response = await this.request(memberId, runId, requestId, signal, () => ({
				...this.requestBase(member, model),
				input: this.resources.materialize(input, model.entry.vision, images),
				tools,
			}), images, (kind, delta, attempt) => this.events.delta({ type: 'run.delta', memberId, runId, requestId, attempt, kind, delta }), output => this.changeOutput(memberId, output))
				.catch(error => {
					// 出错、停止：这次没有可用的锚点，丢掉，仍用上一次的。
					this.optimizer.noteRequestEnd(memberId, undefined);
					throw error;
				});
			this.optimizer.noteRequestEnd(memberId, response.usage?.inputTokens);
			const itemIds = this.db.transaction(() => {
				this.completeRequest(requestId, response);
				this.timeline.markRequested(memberId, requestId, seenThroughItemId);
				// 没有实际产出的一轮也记下，给使用者看，记成没带回，组装上下文时不读。什么都没返回时记一条空文字，网页端才显示得出「空回复」。
				const ids = this.timeline.appendModelOutputs(memberId, requestId, response.output.length > 0 ? response.output : [EMPTY_REPLY]);
				this.timeline.markSeen(memberId, seenThroughItemId);
				return ids;
			});
			this.publishRunStats(memberId, runId);
			// 每个调用在时间线里的条目：工具据此记下是哪次调用做的（如发出的消息）。
			const callItems = new Map(response.output.flatMap((output, index) => output.type === 'function_call' ? [[output, itemIds[index]!] as const] : []));
			const calls = [...callItems.keys()];
			if (calls.length === 0) break;
			this.changeActivity(memberId, {
				phase: 'tools',
				calls: calls.map(call => ({ callId: String(call['call_id']), name: String(call['name']), args: activityArgs(call['arguments']) })),
			});
			// 运行停止时每个调用也都记下结果（没执行、执行到一半），之后再结束运行。
			try {
				await runConcurrently(calls, MAX_CONCURRENT_CALLS, async call => {
					const name = String(call['name']);
					const callId = String(call['call_id']);
					const rawArguments = typeof call['arguments'] === 'string' ? call['arguments'] : '';
					const tracked = approvalWaits.start();
					const { notices, ...result } = await this.executor.call({ memberId, runId, callId, itemId: callItems.get(call)!, name, rawArguments, signal, waitingApproval: tracked.wait, runAllowed })
						.finally(tracked.end);
					this.db.transaction(() => {
						this.timeline.appendToolResult(memberId, requestId, { callId, name, ...result });
						// 工具结果之后单独注入系统提示；notices 只是内部元数据，不写进工具结果。
						for (const text of notices ?? []) this.timeline.appendChangeNotice(memberId, systemNotice(text));
					});
					this.removeActivityCall(memberId, callId);
				});
			} finally {
				// 无论正常、报错还是被中止，都让这一轮的调用和结果一一对应。
				// 正常接着往下跑时不需要 wake；只有这次运行被中止、下次启动要接着处理时才放。
				this.timeline.ensureToolResults(memberId, requestId);
				if (signal.aborted) this.timeline.wakeToolRoundIfComplete(memberId, requestId);
			}
			signal.throwIfAborted();
		}
	}

	/**
	 * 没看过的内容超过上下文长度的四成五时，从最早的开始拿出上下文，直到不超过四成五：先拿不唤醒的，
	 * 会唤醒的本身就超过时也从最早的拿。最新的一条会唤醒的内容总是留着，只要它加上固定内容放得下。
	 * 拿掉的原文还在，在第一条被拿掉的位置放一条说明。
	 */
	private omitOverflow(member: IMember, contextWindow: number): void {
		const memberId = member.memberId;
		const limit = contextWindow * OMIT_RATIO;
		if (this.unseenTokens(memberId) <= limit) return;
		const unseen: { item: TimelineItem; tokens: number }[] = [];
		for (let afterItemId = this.seenThrough(memberId); ;) {
			const items = this.timeline.list(memberId, { afterItemId, limit: 500 });
			if (items.length === 0) break;
			for (const item of items) {
				const tokens = this.context.incomingTokens(memberId, item);
				// 变动说明和计划说明不拿：它们很短，拿掉了成员就不知道有变动、还有哪些事没做。
				if (tokens > 0 && item.kind !== 'change_notice' && item.kind !== 'plan') unseen.push({ item, tokens });
			}
			afterItemId = items.at(-1)!.itemId;
		}
		// 最新的一条会唤醒的内容总是留着：拿掉它，成员就看不到要处理的事。
		const newest = unseen.findLast(entry => entry.item.wakes);
		const kept = newest && newest.tokens + this.optimizer.fixedTokens(member, this.context.prefix(member)) <= contextWindow ? newest : undefined;
		let total = unseen.reduce((sum, entry) => sum + entry.tokens, 0);
		const omitted = new Set<TimelineItem>();
		for (const wakes of [false, true]) {
			for (const entry of unseen) {
				if (total <= limit) break;
				if (entry.item.wakes !== wakes || entry === kept) continue;
				omitted.add(entry.item);
				total -= entry.tokens;
			}
		}
		if (omitted.size === 0) return;
		this.db.transaction(() => this.timeline.omit(memberId, unseen.map(entry => entry.item).filter(item => omitted.has(item))));
		this.backlogs.delete(memberId);
	}

	/** 每轮重建后再用相同的上下文和前缀判断、发请求。重建不重置连压上限。 */
	private async optimizeRounds(
		runId: number, memberId: string, signal: AbortSignal, trigger: 'before_request' | 'after_run',
	): Promise<{ member: IMember; model: IResolvedModel; built: IBuiltContext; prefix: object[]; tools: IModelRequest['tools'] }> {
		const rounds = { full: 0, stalled: 0 };
		let previousWindow: number | undefined;
		for (;;) {
			await this.snapshots.waitForSandbox();
			signal.throwIfAborted();
			this.memberFiles?.assertReady(memberId);
			const member = this.members.requireAi(memberId);
			const model = this.models.resolve(member.model);
			const max = windowOf(model);
			if (trigger === 'before_request' && previousWindow !== max) this.omitOverflow(member, max);
			previousWindow = max;
			const snapshot = this.snapshots.prepare(member);
			const built = this.context.build(memberId);
			const prefix = this.context.prefix(member, snapshot);
			const inputTokens = this.optimizer.inputTokens(member, prefix, built.units, snapshot.tools);
			const room = { member, model, built, prefix, tools: snapshot.tools };
			if (inputTokens < max * OPTIMIZE_RATIO) return room;
			if (!this.optimizer.canOptimize(memberId, max, built.units)) {
				if (inputTokens > max) throw new ModelError('context', `上下文过长（估算约 ${inputTokens} token），没有可整理的旧内容，超过对话模型上限 ${max}`, false);
				return room;
			}
			if (this.compaction.until(memberId)) {
				if (trigger === 'before_request') {
					this.wakeBlockedTools(memberId);
					this.compaction.defer(memberId);
				}
				throw new ModelError('optimization', '上下文整理冷却中，请等待冷却结束或手动整理上下文', false);
			}
			const result = await this.optimizeOnce(runId, member, model, { prefix, units: built.units, inputTokens, snapshot }, signal, trigger, rounds,
				trigger === 'before_request' ? built.seenThroughItemId : undefined);
			if (result.stopReason) {
				if (trigger === 'before_request') this.active.get(memberId)!.blockedThrough = built.seenThroughItemId;
				throw new ModelError('context', result.stopReason, false);
			}
		}
	}

	/** 手动压缩：不管有没有到七成，压一轮。 */
	private async optimizeManually(memberId: string, runId: number, signal: AbortSignal): Promise<void> {
		await this.snapshots.waitForSandbox();
		signal.throwIfAborted();
		this.memberFiles?.assertReady(memberId);
		const member = this.members.requireAi(memberId);
		const model = this.models.resolve(member.model);
		const snapshot = this.snapshots.prepare(member);
		const prefix = this.context.prefix(member, snapshot);
		const units = this.context.units(memberId);
		if (!this.optimizer.canOptimize(memberId, windowOf(model), units)) return;
		await this.optimizeOnce(runId, member, model, { prefix, units, inputTokens: this.optimizer.inputTokens(member, prefix, units, snapshot.tools), snapshot }, signal, 'manual');
	}

	/** 缓存过期前整理：和手动压缩一样压一轮，时机记成 idle。 */
	private async optimizeWhenIdle(memberId: string, runId: number, signal: AbortSignal): Promise<void> {
		// 准备对话快照后再读配置。使用专用模型时可能无法复用对话缓存。
		await this.snapshots.waitForSandbox();
		signal.throwIfAborted();
		this.memberFiles?.assertReady(memberId);
		const member = this.members.requireAi(memberId);
		const model = this.models.resolve(member.model);
		const snapshot = this.snapshots.prepare(member);
		const prefix = this.context.prefix(member, snapshot);
		const units = this.context.units(memberId);
		// 判断之后到开始之前成员又收到了内容，能处理的没有了：这次机会作废。
		if (!this.optimizer.canOptimize(memberId, windowOf(model), units)) {
			const state = this.idleStates.get(memberId);
			if (state) {
				this.idleStates.set(memberId, { ...state, outcome: { kind: 'skipped', reason: 'nothing' } });
				this.events.emit({ type: 'idleCompaction.changed', memberId });
			}
			return;
		}
		await this.optimizeOnce(runId, member, model, { prefix, units, inputTokens: this.optimizer.inputTokens(member, prefix, units, snapshot.tools), snapshot }, signal, 'idle');
	}

	/** 一轮最多征求两份方案。首份合规但压得少时保留备选，第二次上游出错也能用。 */
	private async chooseProposal(
		runId: number, member: IMember, target: ReturnType<ModelConfig['resolveCompaction']>, built: IOptimizationRequest,
		signal: AbortSignal, requests: IOptimizationRequestRecord[], tools: IModelRequest['tools'],
	): Promise<{ proposal: ICheckedProposal; requestId: number; inputEstimate: number; fallbackReason?: string }> {
		const memberId = member.memberId;
		const { model, reasoningEffort } = target;
		const modelKey = `${model.provider.id}\n${model.entry.model}`;
		let input = built.input;
		let backup: { proposal: ICheckedProposal; requestId: number; inputEstimate: number } | undefined;
		let inputEstimate = built.firstEstimate;
		for (const attempt of [1, 2] as const) {
			signal.throwIfAborted();
			this.changeActivity(memberId, { phase: 'optimizing', calls: [], optimizationRequest: attempt, optimizationRequests: requests.slice() });
			const index = requests.length;
			const retries: string[] = [];
			const formatFallbackRequestIds: number[] = [];
			const formatFallbackUsage: IModelUsage[] = [];
			let previousRetries = 0;
			let requestId = 0;
			let response: IModelResponse | undefined;
			const images = { count: 0, base64Bytes: 0 };
			let materialized: object[] | undefined;
			while (!response) {
				const objectOnly = this.jsonSchemaRejected.has(modelKey);
				const id = requestId = this.insertRequest(runId, 'optimization', model, this.timeline.latestItemId(memberId), inputEstimate);
				requests[index] = { requestId, reasoning: '', output: null, problems: [], retries, inputTokens: null, cachedTokens: null, outputTokens: null };
				try {
					// 工具列表保持一致以命中缓存，不实际执行工具。服务不支持 schema 时降级计入本次重试。
					response = await this.request(memberId, runId, id, signal, () => ({ ...this.requestBase(member, model), reasoningEffort,
						input: materialized ??= this.resources.materialize(input, model.entry.vision, images), tools,
						textFormat: objectOnly ? JSON_OBJECT_FORMAT : built.textFormat,
					}), images, (kind, delta, tryNumber) => {
						if (kind !== 'reasoning') return;
						this.events.delta({ type: 'run.delta', memberId, runId, requestId: id, attempt: tryNumber, kind, delta });
					}, () => undefined);
				} catch (error) {
					const usage = error instanceof ModelError ? error.usage : undefined;
					requests[index] = { ...requests[index]!, reasoning: '', error: errorText(error), automaticRetries: previousRetries + this.requestRetryCount(id), formatFallbackRequestIds, ...(formatFallbackUsage.length > 0 && { formatFallbackUsage }),
						inputTokens: usage?.inputTokens ?? null, cachedTokens: usage?.cachedTokens ?? null, outputTokens: usage?.outputTokens ?? null };
					if (signal.aborted) throw error;
					if (!objectOnly && schemaRejected(error)) {
						this.jsonSchemaRejected.add(modelKey);
						retries.push(error.message);
						formatFallbackRequestIds.push(id);
						formatFallbackUsage.push(usage ?? {});
						previousRetries += this.requestRetryCount(id);
						continue;
					}
					if (backup && error instanceof ModelError) return { ...backup, fallbackReason: '第二次请求出错，已采用第一次方案' };
					throw error;
				}
			}
			// 上游请求已经完成。之后核对关键词或应用时即使被中止，也不能留下 running 请求。
			this.completeRequest(requestId, response);
			const proposal = this.optimizer.check(memberId, built, response.output, requests[0]?.retryMode !== 'context_only');
			const low = proposal.lowReduction;
			const retryReason = attempt === 1 && low ? compactionPrompt.lowReduction(low.freedPercent, low.afterPercent) : undefined;
			requests[index] = {
				requestId, reasoning: reasoningText(response.output), output: outputText(response.output), problems: proposal.problems, retries, automaticRetries: previousRetries + this.requestRetryCount(requestId), formatFallbackRequestIds, ...(formatFallbackUsage.length > 0 && { formatFallbackUsage }),
				inputTokens: response.usage?.inputTokens ?? null, cachedTokens: response.usage?.cachedTokens ?? null, outputTokens: response.usage?.outputTokens ?? null,
				...(retryReason ? { retryReason } : {}),
				...(proposal.problemCount ? { problemCount: proposal.problemCount } : {}),
				...(proposal.memorySkipped ? { memorySkipped: true } : {}),
			};
			if (attempt === 1 && (proposal.contextInvalid || low)) {
				if (low) backup = { proposal, requestId, inputEstimate };
				const retry = this.optimizer.retryInput(built, response.output, proposal, retryReason, response.usage?.inputTokens);
				if (!retry) {
					if (backup) return { ...backup, fallbackReason: '重问会超出压缩模型窗口，已采用第一次方案' };
					throw new ModelError('optimization', '重问会超出压缩模型上下文窗口，无法重新请求整理方案', false);
				}
				requests[index] = { ...requests[index]!, retryMode: retry.mode };
				this.publishRunStats(memberId, runId);
				inputEstimate = built.firstEstimate + estimateTokens(retry.input.slice(built.input.length));
				input = retry.input;
				continue;
			}
			if (backup && (proposal.contextInvalid || !proposal.context.length)) return { ...backup, fallbackReason: '第二次方案不合规，已采用第一次方案' };
			if (!proposal.context.length) {
				const reason = requests[0]?.retryMode === 'context_only' && proposal.memoryOnly
					? '两次方案均只有长期记忆修改，缺少可用的摘要或删除操作。上下文和长期记忆均未修改。'
					: proposal.problems.slice(0, 3).join('；');
				throw new ModelError('optimization', reason, false);
			}
			return { proposal, requestId, inputEstimate };
		}
		throw new Error('缺少整理方案');
	}

	private reuseBasis(memberId: string, context: readonly ContextUnit[], conversation: IResolvedModel, shared: number) {
		const response = this.db.get<{ request_id: number; seen_through_item_id: number; provider: string; model: string }>(`
			SELECT request.request_id, request.seen_through_item_id, request.provider, request.model
			FROM model_requests request JOIN runs run ON run.run_id = request.run_id
			WHERE run.member_id = ? AND request.kind = 'response' AND request.status = 'completed'
			ORDER BY run.run_id DESC, request.request_id DESC LIMIT 1`, memberId);
		const previous = this.db.get<{ payload_json: string }>(`SELECT payload_json FROM timeline_items
			WHERE member_id = ? AND kind = 'optimization' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') = 'completed' END
			ORDER BY item_id DESC LIMIT 1`, memberId);
		const last = previous ? JSON.parse(previous.payload_json) as Partial<IOptimization> : undefined;
		const boundary = last?.reuse;
		const lastCompactionRequest = Array.isArray(last?.requests) ? last.requests.at(-1)?.requestId : undefined;
		const responseRequestId = response?.request_id ?? null;
		let sent = 0;
		let requestId = response?.request_id;
		let comparable = false;
		if (boundary && boundary.responseRequestId === responseRequestId) {
			const source = this.db.get<{ provider: string; model: string }>('SELECT provider, model FROM model_requests WHERE request_id = ?', boundary.requestId);
			if (source && Number.isSafeInteger(boundary.units) && boundary.units >= 0) {
				const limit = this.matchReplay(context, source, conversation, boundary.units);
				if (limit !== undefined) {
					sent = limit;
					requestId = boundary.requestId;
					comparable = true;
				}
			}
		} else if (response && (!last || (typeof lastCompactionRequest === 'number' && Number.isSafeInteger(lastCompactionRequest) && response.request_id > lastCompactionRequest))) {
			let available = 0;
			for (const unit of context) {
				if (unit.itemIds.some(id => id > response.seen_through_item_id)) break;
				available++;
			}
			const limit = this.matchReplay(context, response, conversation, available);
			if (limit !== undefined) {
				sent = limit;
				comparable = true;
			}
		}
		return { sent, requestId, responseRequestId, comparable, shared };
	}

	private matchReplay(context: readonly ContextUnit[], source: IModelRef, conversation: IResolvedModel, available: number): number | undefined {
		if (source.provider === conversation.provider.id && source.model === conversation.entry.model) return Math.min(available, context.length);
		let vision: boolean | undefined;
		try { vision = this.models.resolve(source).entry.vision; } catch { /* 旧别名已移除。 */ }
		let units = 0;
		for (const unit of context.slice(0, available)) {
			const old = compactionInput(unit, source);
			if (JSON.stringify(old) !== JSON.stringify(unit.input)) break;
			if (hasResourceImages(unit.input)) {
				if (vision === undefined) return undefined;
				if (vision !== conversation.entry.vision) break;
			}
			units++;
		}
		return units;
	}

	/** 只核对、应用最终采用的一份。整理记录和生效的结果放在同一个事务里，记录排在结果前面。 */
	private async optimizeOnce(
		runId: number, member: IMember, conversation: IResolvedModel,
		context: { prefix: readonly object[]; units: readonly ContextUnit[]; inputTokens: number; snapshot: IContextSnapshot }, signal: AbortSignal, trigger: IOptimization['trigger'],
		rounds: IRounds = { full: 0, stalled: 0 }, through?: number,
	): Promise<IOptimization> {
		const memberId = member.memberId;
		const startedAt = this.now();
		const max = windowOf(conversation);
		const before = this.optimizer.estimate(member, context.prefix, context.units, context.snapshot.tools);
		let compactionModel: IOptimization['compactionModel'];
		let partialTokens: number | undefined;
		let budget: IOptimization['compactionOverflow'];
		const requests: IOptimizationRequestRecord[] = [];
		const record = (status: IOptimization['status'], error: string | null): IOptimization => ({
			runId, trigger, status, error, startedAt, endedAt: this.now(), estimate: { before, after: null }, requests,
			...(compactionModel ? { compactionModel } : {}),
			...(partialTokens !== undefined ? { partialTokens } : {}),
		});
		let saved: { itemId: number; final: IOptimization & { schedule: NonNullable<IOptimization['schedule']> } };
		try {
			// 确认有可整理内容以后才取设置。每轮重新读取，格式降级、重试和重问都使用同一份选择。
			const target = this.models.resolveCompaction(member.compactionModel, conversation, this.effectiveReasoning(member, conversation.defaultReasoning));
			const { model, source, reasoningEffort } = target;
			const ref = { provider: model.provider.id, model: model.entry.model };
			compactionModel = { ...ref, source, reasoning: reasoningEffort };
			const crossModel = ref.provider !== conversation.provider.id || ref.model !== conversation.entry.model;
			const built = this.optimizer.request(member, context.prefix, max, context.units, context.inputTokens, {
				ref, window: windowOf(model), crossModel, dedicated: source !== 'conversation',
				omitImages: model.entry.vision ? undefined : input => this.resources.materialize(input, false),
			}, context.snapshot);
			if (!built) throw new ModelError('context', '没有可整理的旧内容', false);
			const ratio = built.conversationRatio;
			partialTokens = built.partialTokens;
			if (built.overBudget) throw new ModelError('context', `最早一组内容和整理说明超出整理预算（压缩模型上限 ${built.compactionWindow} 的 80%），请更换窗口更大的压缩模型`, false);
			budget = { window: built.compactionWindow, firstEstimate: built.firstEstimate };
			const { proposal, requestId, inputEstimate, fallbackReason } = await this.chooseProposal(runId, member, target, built, signal, requests, context.snapshot.tools);
			this.publishOptimizationRequests(memberId, requests.slice());
			signal.throwIfAborted();
			const verified = await this.optimizer.verifyKeywords(memberId, built, proposal, signal);
			signal.throwIfAborted();
			this.memberFiles?.assertReady(memberId);
			const beforeUnits = this.context.units(memberId);
			const reuse = this.reuseBasis(memberId, beforeUnits, conversation, crossModel ? 0 : built.sharedUnits);
			let shared = 0;
			while (shared < reuse.shared && sameUnit(beforeUnits[shared], context.units[shared])) shared++;
			const sent = Math.max(reuse.sent, shared);
			const sentRequestId = shared > reuse.sent || (!reuse.comparable && shared > 0) ? requestId : reuse.requestId;
			saved = this.db.transaction(() => {
				const appliedRequest = requests.find(request => request.requestId === requestId)!;
				const result: IOptimization = {
					...record('completed', null),
					compactionRatio: calibrationRatio(appliedRequest.inputTokens, inputEstimate),
					...(requests[0]?.retryReason ? { appliedRequestId: requestId } : {}),
					...(proposal.lowReduction ? { lowReduction: proposal.lowReduction } : {}),
					...(fallbackReason ? { fallbackReason } : {}),
				};
				const itemId = this.timeline.appendOptimization(memberId, result);
				const memoryProblems = this.optimizer.apply(memberId, built, verified);
				if (memoryProblems.length) {
					// 校验后记忆可能被用户改过。只更新实际采用的请求，保留原有压缩诊断和计数。
					const index = requests.findIndex(request => request.requestId === requestId);
					const applied = requests[index]!;
					requests[index] = {
						...applied, memorySkipped: true, problems: [...applied.problems, ...memoryProblems],
						problemCount: (applied.problemCount ?? applied.problems.length) + memoryProblems.length,
					};
				}
				// 应用后和下一次检查使用相同的用量口径。只取形状，沿用已有 token 缓存。
				const next = this.members.requireAi(memberId);
				const afterUnits = this.context.units(memberId);
				let kept = 0;
				let tokens = 0;
				while (kept < sent && sameUnit(beforeUnits[kept], afterUnits[kept])) {
					const unit = beforeUnits[kept++]!;
					tokens += unit.tokens.other + unit.tokens.thinking;
				}
				const reliable = reuse.comparable || shared > 0;
				const boundary = reliable && sentRequestId !== undefined ? { responseRequestId: reuse.responseRequestId, requestId: sentRequestId, units: kept } : undefined;
				const snapshot = this.snapshots.prepare(next, { reusableTokens: reliable ? tokens : undefined });
				const prefix = this.context.prefix(next, snapshot);
				const units = this.context.unitInfos(memberId);
				const after = this.optimizer.estimate(next, prefix, units, snapshot.tools);
				// 压缩请求的计数方式和对话不同时，保留整理前有效的对话侧校准，绝不拿压缩模型用量折算。
				const input = built.separateCalibration
					? ratio === undefined ? after : this.optimizer.calibratedTokens(next, prefix, units, ratio, snapshot.tools)
					: this.optimizer.inputTokens(next, prefix, units, snapshot.tools);
				const conversationCalibration = built.separateCalibration ? {
					provider: conversation.provider.id, model: conversation.entry.model,
					throughItemId: this.timeline.latestItemId(memberId), ratio, tokens: input,
				} : undefined;
				const high = input >= max * OPTIMIZE_RATIO;
				const needsMore = input > max || (high && this.optimizer.canOptimize(memberId, max, units));
				const freed = built.before - after;
				const outcome = compactionProgress(rounds, built.chunkTokens, freed, !!proposal.lowReduction, needsMore);
				const limit = input > max ? `超过对话模型上限 ${max}` : `未降至对话模型上限 ${max} 的 70% 以下`;
				const stopReason = outcome.reason ? `${outcome.reason}，上下文仍约 ${input} token，${limit}` : undefined;
				const endedAt = this.now();
				const schedule = this.compaction.next(memberId, { ...result, endedAt }, {
					...outcome, high, needsMore, freed, blockedThrough: stopReason ? through : undefined,
				});
				if (stopReason && through) this.wakeBlockedTools(memberId);
				const final = { ...result, endedAt, schedule, stopReason, conversationCalibration, reuse: boundary, estimate: { before, after } };
				this.timeline.updateOptimization(memberId, itemId, final);
				return { itemId, final };
			});
		} catch (error) {
			if (error instanceof PendingFileOperationError) throw error;
			const stopped = signal.aborted;
			const reason = stopped ? this.active.get(memberId)?.stopReason ?? '已暂停' : errorText(error);
			const failed: IOptimization = {
				...record(stopped ? 'stopped' : 'failed', reason),
				...(!stopped && error instanceof ModelError && error.retryDecision?.reason === 'wait_too_long'
					&& { retryAfterAt: error.retryDecision.retryAfterAt ?? null }),
				...(!stopped && budget && error instanceof ModelError && error.inputTooLong ? { compactionOverflow: budget } : {}),
			};
			const schedule = stopped ? undefined : this.compaction.next(memberId, failed, {
				high: context.inputTokens >= max * OPTIMIZE_RATIO, blockedThrough: through,
			});
			const itemId = this.db.transaction(() => {
				if (through && !stopped) this.wakeBlockedTools(memberId);
				return this.timeline.appendOptimization(memberId, { ...failed, schedule });
			});
			if (schedule && this.started && !this.members.get(memberId)?.deleted) this.compaction.set(memberId, itemId, schedule);
			if (through && !stopped) {
				this.active.get(memberId)!.blockedThrough = through;
				throw new ModelError('optimization', `上下文整理失败：${reason}`, false);
			}
			throw error;
		}
		if (this.started && !this.members.get(memberId)?.deleted) this.compaction.set(memberId, saved.itemId, saved.final.schedule);
		this.publishRunStats(memberId, runId);
		return saved.final;
	}

	/** 请求前整理被拦时，模型还没读到的工具结果也算待处理内容。重试只读结果，不执行工具。 */
	private wakeBlockedTools(memberId: string): void {
		const row = this.db.get<{ request_id: number }>(`
			SELECT request_id FROM timeline_items WHERE member_id = ? AND kind = 'tool_result'
				AND item_id > ? AND context_state = 'visible' ORDER BY item_id DESC LIMIT 1`, memberId, this.seenThrough(memberId));
		if (row) this.timeline.wakeToolRoundIfComplete(memberId, row.request_id);
	}

	/** 运行结束时要不要马上压缩：输入到了七成，有可以处理的内容，不在失败后的冷却时间里。 */
	private shouldOptimizeAfterRun(memberId: string): boolean {
		const member = this.members.get(memberId);
		if (!member || member.type !== 'ai' || member.paused || this.compaction.until(memberId)) return false;
		let model: IResolvedModel;
		try {
			model = this.models.resolve(member.model);
		} catch {
			return false;
		}
		const max = windowOf(model);
		const units = this.context.unitInfos(memberId);
		return this.optimizer.inputTokens(member, this.context.prefix(member), units) >= max * OPTIMIZE_RATIO
			&& this.optimizer.canOptimize(memberId, max, units);
	}

	/**
	 * 上一次回复运行停在了工具结果上：最后一次完成的回复请求调用了工具，结果还在上下文里，模型还没看过。
	 * 最后一次请求按运行、再按请求倒序找，原因见 Optimizer 的 measure。
	 */
	private stoppedOnToolResults(memberId: string): boolean {
		const last = this.db.get<{ request_id: number }>(`
			SELECT request.request_id FROM model_requests request JOIN runs run ON run.run_id = request.run_id
			WHERE run.member_id = ? AND request.kind = 'response' AND request.status = 'completed' ORDER BY run.run_id DESC, request.request_id DESC LIMIT 1
		`, memberId);
		if (!last) return false;
		return this.timeline.forRequest(memberId, last.request_id).some(item => item.contextState === 'visible'
			&& (item.kind === 'tool_result' || (item.kind === 'model_output' && item.output.type === 'function_call')));
	}

	private setActivity(memberId: string, activity: IMemberActivity | undefined): void {
		if (activity) this.activities.set(memberId, activity);
		else this.activities.delete(memberId);
		this.events.delta({ type: 'member.activity', memberId, activity: activity ?? null });
	}

	/** 换到新的一步。 */
	private changeActivity(memberId: string, change: Pick<IMemberActivity, 'phase' | 'calls'> & {
		readonly optimizationRequest?: 1 | 2;
		readonly optimizationRequests?: readonly IOptimizationRequestRecord[];
	}): void {
		const current = this.activities.get(memberId);
		// 整理上下文时留着已完成的请求（重新请求时接着显示）；换到别的一步就清空。
		if (current) this.setActivity(memberId, {
			...current, ...change, request: undefined, optimizationRequest: change.optimizationRequest ?? null, output: null, since: Date.now(),
			optimizationRequests: change.phase === 'optimizing' ? change.optimizationRequests ?? current.optimizationRequests : [],
		});
	}

	/**
	 * 整理上下文时把已完成的请求推给网页端：进行中就能看到每次请求的思考、输出和不合规的地方，不用等整轮结束。
	 * 还是同一步，since 不变，网页端正在显示的流式思考才不会断。
	 */
	private publishOptimizationRequests(memberId: string, requests: readonly IOptimizationRequestRecord[]): void {
		const current = this.activities.get(memberId);
		if (current?.phase === 'optimizing') this.setActivity(memberId, { ...current, request: undefined, optimizationRequests: requests });
	}

	/** 一次运行到现在为止的统计：请求次数和 token 合计，和运行列表里的算法一样。 */
	private runStats(runId: number, kind: RunKind, startedAt: number): IRunStats {
		const totals = this.db.get<RunAggregates>(`SELECT ${RUN_AGGREGATES} FROM model_requests request WHERE request.run_id = ?`, runId)!;
		return { runId, kind, startedAt, ...runTotals(totals) };
	}

	/**
	 * 这次运行到现在为止的统计推给网页端：每次请求完成时更新「运行中」那一行。还是同一步，since 不变，
	 * 网页端正在显示的流式思考才不会断。纯压缩运行不推：没有「运行中」那一行，每次请求的用量在 optimizationRequests 里。
	 */
	private publishRunStats(memberId: string, runId: number): void {
		const current = this.activities.get(memberId);
		if (current?.run.runId !== runId || current.run.kind !== 'response') return;
		const run = this.runStats(runId, current.run.kind, current.runStartedAt);
		// 没变就不推：模型没报告用量的请求完成后统计和上一次一样。
		if (JSON.stringify(current.run) === JSON.stringify(run)) return;
		this.setActivity(memberId, { ...current, run });
	}

	/** 请求模型时模型开始输出另一项；重试时回到 null。还是同一步，这一步开始的时间不变。 */
	private changeOutput(memberId: string, output: ModelOutputStart | null): void {
		const current = this.activities.get(memberId);
		if (current?.phase !== 'model' || JSON.stringify(current.output) === JSON.stringify(output)) return;
		this.setActivity(memberId, { ...current, output, request: output && current.request ? { ...current.request, streaming: true } : current.request });
	}

	/** 一个工具调用执行完了：从正在执行的里去掉，这一步开始的时间不变。 */
	private removeActivityCall(memberId: string, callId: string): void {
		const current = this.activities.get(memberId);
		if (current) this.setActivity(memberId, { ...current, calls: current.calls.filter(call => call.callId !== callId) });
	}

	/** 模型的上下文长度。模型没配好时按默认长度算，真正请求时再报错。 */
	private contextWindow(member: IMember): number {
		try {
			return windowOf(this.models.resolve(member.model));
		} catch {
			return DEFAULT_CONTEXT_WINDOW;
		}
	}

	/** 没看过的内容估算多少 token：接着上次算到的那一条往后加，每次只算新来的。 */
	private unseenTokens(memberId: string): number {
		const seenThrough = this.seenThrough(memberId);
		let backlog = this.backlogs.get(memberId);
		if (!backlog || backlog.seenThrough !== seenThrough) {
			backlog = { seenThrough, throughItemId: seenThrough, tokens: 0 };
			if (!this.db.inTransaction) this.backlogs.set(memberId, backlog);
		} else if (this.db.inTransaction) {
			backlog = { ...backlog };
		}
		for (;;) {
			const items = this.timeline.list(memberId, { afterItemId: backlog.throughItemId, limit: 500 });
			if (items.length === 0) return backlog.tokens;
			for (const item of items) backlog.tokens += this.context.incomingTokens(memberId, item);
			backlog.throughItemId = items.at(-1)!.itemId;
		}
	}

	private seenThrough(memberId: string): number {
		return this.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)?.seen_through_item_id ?? 0;
	}

	private requestBase(member: IMember, model: IResolvedModel) {
		return {
			connection: { baseUrl: model.provider.baseUrl, endpointMode: model.provider.endpointMode, apiKey: model.provider.apiKey },
			model: model.entry.model,
			reasoningEffort: this.effectiveReasoning(member, model.defaultReasoning),
			maxOutputTokens: model.entry.maxOutputTokens,
			promptCacheKey: cacheKeyFor(this.cacheSalt, member.memberId),
		};
	}

	/** 成员实际用的思考强度：成员自己设置的（none 表示不发）优先，没设置时用模型设置里的默认思考强度。 */
	private effectiveReasoning(member: IMember, defaultReasoning: string | undefined): string | null {
		if (member.reasoningEffort === REASONING_OFF) return null;
		return member.reasoningEffort ?? defaultReasoning ?? null;
	}

	private insertRequest(runId: number, kind: RunKind, model: IResolvedModel, seenThroughItemId: number, estimated: number): number {
		return this.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at,
			context_window, estimated_input_tokens, attempt_count) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, 0)`,
			runId, kind, model.provider.id, model.entry.model, seenThroughItemId, Date.now(), windowOf(model), estimated).lastId;
	}

	private completeRequest(requestId: number, response: IModelResponse): void {
		const ended = Date.now();
		this.db.transaction(() => {
			this.db.run(`UPDATE model_requests SET status = 'completed', input_tokens = ?, cached_tokens = ?, output_tokens = ?, ended_at = ? WHERE request_id = ?`,
				response.usage?.inputTokens ?? null, response.usage?.cachedTokens ?? null, response.usage?.outputTokens ?? null, ended, requestId);
			this.finishAttempt(requestId, () => this.db.run(`UPDATE model_request_attempts SET status = 'completed', ended_at = ? WHERE request_id = ? AND status = 'running'`, ended, requestId));
		});
	}

	private requestActivity(memberId: string, request: IRequestActivity | undefined, started = false): void {
		const current = this.activities.get(memberId);
		if (!current) return;
		const { run } = current;
		this.setActivity(memberId, { ...current, request, output: null, run: started ? this.runStats(run.runId, run.kind, run.startedAt) : run });
	}

	private async request(
		memberId: string, runId: number, requestId: number, signal: AbortSignal, prepare: () => IModelRequest,
		images: { count: number; base64Bytes: number },
		onDelta: (kind: 'text' | 'reasoning', delta: string, attempt: number) => void, onOutput: (output: ModelOutputStart | null) => void,
	): Promise<IModelResponse> {
		let request: IModelRequest;
		try {
			signal.throwIfAborted();
			request = prepare();
		} catch (error) {
			this.finishFailedRequest(requestId, signal.aborted, '模型请求准备阶段未完成');
			throw error;
		}
		for (let attempt = 1; ; attempt++) {
			if (signal.aborted) {
				this.finishFailedRequest(requestId, true, '模型请求已停止');
				throw signal.reason;
			}
			const started = Date.now();
			this.db.transaction(() => {
				this.db.run(`UPDATE model_requests SET attempt_count = ?, attempt_started_at = ?, image_count = ?, image_base64_bytes = ? WHERE request_id = ?`,
					attempt, started, images.count, images.base64Bytes, requestId);
				if (attempt > 1) this.writeAttempt(requestId, () => this.db.run(`INSERT INTO model_request_attempts (request_id, attempt, started_at, status) VALUES (?, ?, ?, 'running')`, requestId, attempt, started));
			});
			this.requestActivity(memberId, { requestId, attempt }, true);
			let response: IModelResponse;
			try {
				const markStreaming = () => {
					const current = this.activities.get(memberId);
					if (current?.request && !current.request.streaming) this.setActivity(memberId, { ...current, request: { ...current.request, streaming: true } });
				};
				response = await this.client.respond(request, signal, (kind, delta) => {
					markStreaming();
					onDelta(kind, delta, attempt);
				}, output => {
					if (this.activities.get(memberId)?.phase === 'optimizing') markStreaming();
					onOutput(output);
				}, bytes => {
					try { this.db.run('UPDATE model_requests SET body_bytes = ? WHERE request_id = ?', bytes, requestId); }
					catch { /* 诊断采集失败不影响模型调用。 */ }
				});
				signal.throwIfAborted();
			} catch (caught) {
				const error = caught instanceof ModelError ? caught : new ModelError('unknown', '调用模型出错');
				const stopped = signal.aborted || error.code === 'stopped';
				const ended = Date.now();
				const decision = decideRetry(error.evidence, attempt, stopped, ended, Math.random);
				const category = stopped ? 'stopped' : error.category;
				const summary = failureSummary(error.evidence, category);
				const evidence = diagnosticEvidence(error.evidence, request.connection.apiKey);
				const final = decision.nextAt === undefined;
				const detail = decision.reason === 'wait_too_long' ? `${summary}，已停止自动等待`
					: decision.reason === 'input_limit' || decision.reason === 'quota' ? `${summary}，已停止自动重发` : summary;
				this.db.transaction(() => {
					this.finishAttempt(requestId, () => this.db.run(`INSERT INTO model_request_attempts (request_id, attempt, started_at, ended_at, status, category, basis, evidence_json, decision_json, summary)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (request_id, attempt) DO UPDATE SET ended_at = excluded.ended_at,
						status = excluded.status, category = excluded.category, basis = excluded.basis, evidence_json = excluded.evidence_json,
						decision_json = excluded.decision_json, summary = excluded.summary`, requestId, attempt, started, ended, stopped ? 'stopped' : 'failed',
						category, error.basis, JSON.stringify(evidence), JSON.stringify(decision), summary));
					if (final) this.finishFailedRequest(requestId, stopped, detail, category, decision.reason, decision.retryAfterAt, error.usage);
				});
				this.log?.write(stopped ? 'model.request.stopped' : final ? 'model.request.failed' : 'model.request.retry', {
					memberId, runId, requestId, attempt, category, code: evidence.code, status: evidence.httpStatus, upstreamStatus: evidence.upstreamStatus,
					decision: decision.reason, waitMs: decision.waitMs, elapsedMs: ended - started,
				});
				if (final) {
					this.requestActivity(memberId, { requestId, attempt, discard: true });
					if (stopped) {
						const active = this.active.get(memberId);
						if (active && !signal.aborted) {
							active.sdkStopped = true;
							this.abort(active, SDK_STOPPED);
						}
						throw signal.reason ?? error;
					}
					throw new ModelError(error.code, detail, error.evidence, error.usage, decision);
				}
				this.requestActivity(memberId, { requestId, attempt, retry: { at: decision.nextAt!, maxRetries: decision.maxRetries, category } });
				try { await waitForRetry(decision.nextAt!, signal); }
				catch {
					this.finishFailedRequest(requestId, true, '模型请求已停止', 'stopped', 'stopped', undefined, error.usage);
					this.log?.write('model.request.stopped', { memberId, runId, requestId, attempt, category: 'stopped', decision: 'stopped' });
					this.requestActivity(memberId, undefined);
					throw signal.reason;
				}
				continue;
			}
			const info = response.diagnostics;
			if (info && ((!info.textLength && !info.calls) || info.refusals || (info.doneItems && info.finalItems !== null && info.doneItems !== info.finalItems))) {
				this.log?.write('model.response', { memberId, runId, requestId, attempt, ...info, ...response.usage });
			}
			return response;
		}
	}

	private requestRetryCount(requestId: number): number {
		return this.db.get<{ count: number }>('SELECT MAX(0, attempt_count - 1) AS count FROM model_requests WHERE request_id = ?', requestId)?.count ?? 0;
	}

	/** 可选明细约束失败时保留主记录。其他 SQLite 错误由主事务处理。 */
	private writeAttempt(requestId: number, write: () => void): boolean {
		try { write(); return true; }
		catch (error) {
			const sqlite = error as { code?: string; errcode?: number };
			// ABORT 类约束只取消当前 SQL。ROLLBACK 类触发器已经结束整个事务。
			if (sqlite.code !== 'ERR_SQLITE_ERROR' || sqlite.errcode === undefined || (sqlite.errcode & 0xff) !== 19 || !this.db.hasWriteTransaction) throw error;
			this.log?.write('model.diagnostics.write_failed', { requestId });
			return false;
		}
	}

	private finishAttempt(requestId: number, write: () => void): void {
		if (!this.writeAttempt(requestId, write)) this.writeAttempt(requestId, () => this.db.run(
			`DELETE FROM model_request_attempts WHERE request_id = ? AND status = 'running'`, requestId));
	}

	private finishFailedRequest(requestId: number, stopped: boolean, summary: string,
		category: FailureCategory = stopped ? 'stopped' : 'unknown', reason: RetryReason = stopped ? 'stopped' : 'not_retryable', retryAfterAt?: number,
		usage?: IModelUsage,
	): void {
		this.db.run(`UPDATE model_requests SET status = ?, error = ?, ended_at = ?, failure_category = ?, retry_reason = ?, retry_after_at = ?,
			input_tokens = ?, cached_tokens = ?, output_tokens = ? WHERE request_id = ?`,
			stopped ? 'stopped' : 'failed', summary, Date.now(), category, reason, retryAfterAt ?? null,
			usage?.inputTokens ?? null, usage?.cachedTokens ?? null, usage?.outputTokens ?? null, requestId);
	}
}

function waitForRetry(at: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const abort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, Math.max(0, at - Date.now()));
		signal.addEventListener('abort', abort, { once: true });
	});
}

/** 只按结构化参数或协议错误码降级。 */
function schemaRejected(error: unknown): error is ModelError {
	if (!(error instanceof ModelError) || error.category !== 'client_error') return false;
	const { code, parameter, reportedCodes } = error.evidence;
	const schemaCode = (value: string | undefined) => value === 'unsupported_response_format' || value === 'invalid_json_schema';
	return schemaCode(code) || reportedCodes?.some(item => schemaCode(item.value)) === true
		|| parameter === 'text.format' || parameter === 'text.format.type' || parameter === 'response_format' || parameter === 'response_format.type';
}

/** 运行、压缩出错时记下的原因：模型的错误原样写，别的是运行时内部错误。 */
function errorText(error: unknown): string {
	return error instanceof ModelError ? error.message : `运行时内部错误：${errorMessage(error)}`;
}

/**
 * 同时执行，最多 limit 个，按给出的顺序启动：立刻完成的调用（比如发消息）完成顺序就是给出的顺序。
 * 全部结束后，如果有出错的，抛出第一个错误。
 */
async function runConcurrently<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const errors: unknown[] = [];
	const lane = async () => {
		while (next < items.length) {
			try {
				await worker(items[next++]!);
			} catch (error) {
				errors.push(error);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
	if (errors.length > 0) throw errors[0];
}

/** 推送用的工具参数：解析出来，长文字截短，太长的数组只留前几项，嵌套太深的省略。解析不了时省略。 */
function activityArgs(raw: unknown): unknown {
	if (typeof raw !== 'string') return undefined;
	try {
		return shorten(JSON.parse(raw), 0);
	} catch {
		return undefined;
	}
}

function shorten(value: unknown, depth: number): unknown {
	if (typeof value === 'string') return clipEnd(value, ACTIVITY_TEXT_LIMIT);
	if (value === null || typeof value !== 'object') return value;
	if (depth >= 3) return undefined;
	if (Array.isArray(value)) return value.slice(0, 10).map(item => shorten(item, depth + 1));
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item, depth + 1)]));
}

/** 模型的上下文长度，models.json 没写时按默认长度算。 */
function windowOf(model: IResolvedModel): number {
	return model.entry.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

/** token 数写成 23.4k 这样；整千时不带小数。 */
function kilo(tokens: number): string {
	return tokens < 1000 ? String(tokens) : `${Number((tokens / 1000).toFixed(1))}k`;
}

function sameUnit(left: ContextUnit | undefined, right: ContextUnit | undefined): boolean {
	return left !== undefined && right !== undefined && left.kind === right.kind && left.requestId === right.requestId
		&& left.itemIds.length === right.itemIds.length && left.itemIds.every((id, index) => id === right.itemIds[index])
		&& JSON.stringify(left.input) === JSON.stringify(right.input);
}

function hasResourceImages(input: readonly object[]): boolean {
	return input.some(item => Object.values(item).some(value => Array.isArray(value) && value.some(part => part?.type === 'input_image')));
}
