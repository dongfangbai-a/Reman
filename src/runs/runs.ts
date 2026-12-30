import { CONTINUATION_FIELDS, ScheduledRetries, type IRetryWait, type IRunContinuation, type IScheduledRetry, type RunStartReason, type RunStopReason } from './scheduling.ts';
import { Secrets } from '../common/secrets.ts';
import type { RuntimeLog } from '../common/runtimeLog.ts';
import { cacheUsage, reportedTokens } from '../models/promptCache.ts';
import type { FinishCapture, ModelRequestDebug } from '../models/requestDebug.ts';
import { addCacheTotals, cacheAggregateSql, usageValues, USAGE_UPDATE, type CacheTotals } from './cacheUsage.ts';
import { CacheComparisons } from './cacheComparison.ts';
import { compactionInput, isIncoming } from './context.ts';
import { PendingFileOperationError, type MemberFileOperations } from '../members/fileOperations.ts';
import { compactionPrompt } from './compactionPrompt.ts';
import type { EventHub } from '../common/events.ts';
import { errorMessage, invalid, notFound, RuntimeError } from '../common/errors.ts';
import { isRecord } from '../common/json.ts';
import { clipEnd } from '../common/text.ts';
import type { Database } from '../database/database.ts';
import { DEFAULT_IDLE_COMPACTION, type IIdleCompaction } from '../members/idleCompaction.ts';
import type { IMember, Members } from '../members/members.ts';
import { cacheKeyFor } from '../models/cacheKey.ts';
import { ModelError, type IModelClient, type IModelResponse, type IModelRequest, type IModelUsage, type ModelOutputStart } from '../models/client.ts';
import type { IModelRef, IResolvedModel, ModelConfig } from '../models/config.ts';
import { decideRetry, diagnosticEvidence, failureSummary, MAX_AUTOMATIC_RETRIES, safeTransport, type FailureCategory, type RetryReason } from '../models/failures.ts';
import { DETAIL_CANDIDATE, EXCEPTIONAL_REQUEST, LAST_REQUEST_ISSUE, RECOVERED_OPTIMIZATION, presentOptimizationRequest, readLocalRunFailure, recoverRequestAttempts, requestIssue, runIssueText, runRetryAfter, type IRequestActivity, type IRequestIssueRow, type IRunIssue, type LocalRunFailure } from './requestDiagnostics.ts';
import { systemNotice, type IModelOutputItem, type IOptimization, type IOptimizationRequestRecord, type Timeline, type TimelineItem } from '../timeline/timeline.ts';
import type { IImageStats, ImageMetadata, Resources } from '../resources/resources.ts';
import type { ToolExecutor } from '../tools/executor.ts';
import { CompactionSchedule, OPTIMIZE_RATIO, compactionProgress, type IRounds } from './compaction.ts';
import { ApprovalWaits } from './approvalWaits.ts';
import type { ContextBuilder, ContextUnit, IBuiltContext } from './context.ts';
import { describeContextPreview, type IContextPreview } from './contextPreview.ts';
import { calibrationRatio, distribute, outputText, reasoningText, type ICheckedProposal, type IContextUsage, type IOptimizationRequest, type Optimizer } from './optimizer.ts';
import { ESTIMATE_VERSION, estimateItemTokens, fingerprint, itemEstimates } from './tokens.ts';
import type { IMeasuredUsage, UsageBasis } from './inputEstimate.ts';
import type { ContextSnapshots, IContextSnapshot } from './snapshots.ts';
import { readUsageOverview, usageFailedCount, usageGroups, type IUsageOverview, type UsageGranularityInput, type UsageRange } from './usageOverview.ts';

export type { IUsageBucket, IUsageKindGroup, IUsageOverview, IUsageSeriesPoint, IUsageSummary, IUsageWindow, UsageGranularity, UsageGranularityInput, UsageRange } from './usageOverview.ts';

export type RunKind = 'response' | 'optimization';
export type RunStatus = 'running' | 'completed' | 'failed' | 'stopped';

const UNKNOWN_UPSTREAM = '运行中断，未确认上游结果';

const SDK_STOPPED = '模型服务中止了请求';

export interface IRun extends IRunStats {
	readonly memberId: string;
	readonly status: RunStatus;
	readonly error: string | null;
	readonly endedAt: number | null;
	readonly issue?: IRunIssue;
	readonly recoveredOptimization?: true;
	readonly recoveredOptimizationRetries?: number;
	readonly hasRecoveredOptimizationDetails?: boolean;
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
export interface IUsageCoverage extends Readonly<CacheTotals> {
	readonly inputReports: number;
	readonly cachedReports: number;
	readonly outputReports: number;
}

export interface IRunStats extends IUsageCoverage {
	/** 同一批可计时的成功请求。用实报总输出除以总耗时，不平均各步速度。 */
	readonly outputSpeed?: { readonly outputTokens: number; readonly durationMs: number; readonly requests: number };
	readonly endedRequests: number;
	readonly successfulRequests: number;
	readonly automaticRetries: number;
	readonly responseRetries: number;
	readonly hasResponseDiagnostics: boolean;
	/** 按请求摘要和已有尝试判断能否展开，不预读错误详情。 */
	readonly hasResponseDetails: boolean;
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
	/** 仅用量看板的模型分组返回，与运行记录采用相同的有效计时口径。 */
	readonly outputSpeed?: IRunStats['outputSpeed'];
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
	/** 直接调用 shell 为 true；工具脚本里只列出正在初始化的子调用序号。就绪即移除。 */
	readonly sandboxInitializing?: true | readonly number[];
}

/**
 * 正在运行的成员在做什么：model 是在等模型回复（思考或写字），tools 是在执行工具，optimizing 是在整理上下文。
 * output 是请求模型时模型正在输出的那一项：思考、文字，或者工具调用和工具名；还没开始输出、模型服务不说、
 * 不在请求模型时是 null。整理时也只报告输出类型，不推送方案正文。optimizationRequest 是整理上下文时的第几次请求：第一次的方案不合规或减少量过小、重新请求时是 2，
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
	readonly runId: number;
	readonly startedAt: number;
	readonly waitedMs: number;
	stopCode?: RunStopReason;
	shuttingDown?: true;
	readonly kind: RunKind;
	readonly controller: AbortController;
	readonly approvalWaits: ApprovalWaits;
	done: Promise<void>;
	/** 中止的原因，记进运行。 */
	stopReason?: string;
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

class RunWriteError extends Error {
	constructor(cause: unknown) { super('运行状态写入失败', { cause }); }
}

class RecoveryProofError extends Error {
	constructor() { super('运行中断，无法恢复处理阶段'); }
}

interface IRequestCheckpoint {
	readonly id: number;
	readonly status: RunStatus;
	readonly attempts: number | null;
	readonly through: number;
	readonly kind: RunKind;
	readonly started: number | null;
	readonly provider: string;
	readonly model: string;
}

interface IPreparedRequest {
	readonly model: IResolvedModel;
	readonly estimated: number;
	readonly predicted: number;
	readonly budget: number;
	readonly basis: UsageBasis;
	readonly reason: string;
	readonly partial?: boolean;
	readonly request: IModelRequest;
}

class RequestPreparationError extends Error {
	constructor(cause: unknown) { super(errorText(cause), { cause }); }
}

interface IResponseInput {
	readonly input: object[];
	readonly images: IImageStats;
	readonly member: IMember;
	readonly model: IResolvedModel;
	readonly built: IBuiltContext;
	readonly prefix: readonly object[];
	readonly tools: IModelRequest['tools'];
	readonly measured: IMeasuredUsage;
}

interface IOptimizationContext {
	readonly metadata: ImageMetadata;
	readonly prefix: readonly object[];
	readonly units: readonly ContextUnit[];
	readonly measured: IMeasuredUsage;
	readonly snapshot: IContextSnapshot;
}

type ICompactionModel = NonNullable<IOptimization['compactionModel']>;
type ICompactionTarget = ReturnType<ModelConfig['resolveCompaction']>;
type IOptimizationMetrics = Pick<IOptimizationRequest, 'sharedUnits' | 'before' | 'inputTokens' | 'contextWindow' | 'compactionWindow'
	| 'firstEstimate' | 'separateCalibration' | 'chunkTokens' | 'partialTokens' | 'summaryShare'>;

interface IOptimizationAttempt {
	readonly version?: number;
	readonly inputProof?: string;
	readonly target: ICompactionModel;
	readonly conversation: IModelRef;
	readonly metrics: IOptimizationMetrics;
}

interface IOptimizationProgress {
	readonly startedAt: number;
	readonly trigger: IOptimization['trigger'];
	readonly beforeUsage?: NonNullable<IOptimization['contextUsage']>['before'];
	readonly rounds: IRounds;
	readonly groups: readonly (readonly [number, readonly number[]])[];
	readonly carriedNumbers: readonly number[];
	readonly partial: boolean;
	readonly memoryBefore: string;
	readonly requests: IOptimizationRequestRecord[];
	readonly proposalNumber: 1 | 2;
	readonly first?: { readonly requestId: number; readonly response: IModelResponse; readonly estimated: number; readonly sent: IOptimizationAttempt };
	readonly sent?: IOptimizationAttempt;
	readonly returned?: IModelResponse;
}

/** 一次空闲整理机会随运行登记和结束写入，重启沿用原来的空闲起点。 */
interface IIdleState {
	chance: boolean;
	/** 计时用的设置；设置变了（开关、K、M）时和成员现在的对一下。 */
	settings: IIdleCompaction;
	/** 最后一次运行结束的时间（K 从这里起算）；运行中或没有机会时是 undefined。 */
	idleSince: number | undefined;
	outcome: IIdleCompactionOutcome | undefined;
}

const SUCCESSFUL_REQUEST = `FILTER (WHERE request.status = 'completed')`;
const TIMED_REQUEST = `FILTER (WHERE request.output_duration_ms > 0 AND request.output_tokens > 0 AND request.status = 'completed')`;
// 用同一次聚合统计成功用量。仅异常请求需要判断是否有展开入口。
const RUN_AGGREGATES = `COUNT(request.request_id) AS requestCount, COUNT(request.ended_at) AS endedRequests,
	COUNT(*) ${SUCCESSFUL_REQUEST} AS successfulRequests, ${cacheAggregateSql('', SUCCESSFUL_REQUEST)},
	COALESCE(SUM(request.input_tokens) ${SUCCESSFUL_REQUEST}, 0) AS inputTokens, SUM(request.cached_tokens) ${SUCCESSFUL_REQUEST} AS cachedTokens,
	COALESCE(SUM(request.output_tokens) ${SUCCESSFUL_REQUEST}, 0) AS outputTokens,
	COUNT(request.input_tokens) ${SUCCESSFUL_REQUEST} AS inputReports, COUNT(request.cached_tokens) ${SUCCESSFUL_REQUEST} AS cachedReports,
	COUNT(request.output_tokens) ${SUCCESSFUL_REQUEST} AS outputReports,
	SUM(request.output_tokens) ${TIMED_REQUEST} AS timedTokens, SUM(request.output_duration_ms) ${TIMED_REQUEST} AS timedMs,
	COUNT(*) ${TIMED_REQUEST} AS timedRequests,
	COALESCE(SUM(request.attempt_count - 1) FILTER (WHERE request.attempt_count > 1), 0) AS automaticRetries,
	COALESCE(SUM(request.attempt_count - 1) FILTER (WHERE request.attempt_count > 1 AND request.kind = 'response'), 0) AS responseRetries,
	COUNT(*) FILTER (WHERE request.kind = 'response' AND ${EXCEPTIONAL_REQUEST}) AS responseDiagnostics,
	COUNT(*) FILTER (WHERE request.kind = 'response' AND ${DETAIL_CANDIDATE}) AS responseDetails`;
type RunAggregates = Omit<IRunStats, 'runId' | 'kind' | 'startedAt' | 'hasResponseDiagnostics' | 'hasResponseDetails' | 'outputSpeed'> & {
	responseDiagnostics: number; responseDetails: number;
	timedTokens: number | null; timedMs: number | null; timedRequests: number;
};

function runTotals<T extends RunAggregates>({ responseDiagnostics, responseDetails, timedTokens, timedMs, timedRequests, ...totals }: T) {
	for (const key of ['cacheWrite', 'cacheWrite30m', 'cacheWrite12h', 'plainInput'] as const) {
		if (!totals[`${key}Reports`]) {
			delete totals[`${key}Tokens`];
			delete totals[`${key}Reports`];
		}
	}
	return {
		...totals, hasResponseDiagnostics: responseDiagnostics > 0, hasResponseDetails: responseDetails > 0,
		...(timedTokens && timedMs && { outputSpeed: { outputTokens: timedTokens, durationMs: timedMs, requests: timedRequests } }),
	};
}

function runIssue(status: RunStatus, stopCode: RunStopReason | LocalRunFailure | null, row: IRequestIssueRow | undefined, positionUnknown = false): IRunIssue | undefined {
	if (positionUnknown) return { code: 'position_unknown' };
	if (status === 'stopped' && (stopCode === 'result_unknown' || stopCode === 'recovery_incomplete' || stopCode === 'sdk_stopped' || stopCode === 'deleted')) {
		return { code: stopCode };
	}
	if (status !== 'failed' && status !== 'stopped') return undefined;
	const local = readLocalRunFailure(stopCode);
	if (local) return { code: local };
	return requestIssue(row) ?? (status === 'failed' && row?.kind === 'optimization' ? { code: 'optimization_failed' } : undefined);
}

/** 模型什么都没返回时代它记下的一条空文字。 */
const EMPTY_REPLY: IModelOutputItem = { type: 'message', role: 'assistant', content: [] };
/** 一轮里的工具调用同时执行，最多这么多个。 */
const MAX_CONCURRENT_CALLS = 8;
/** 短暂的冷启动不闪提示。 */
const SANDBOX_HINT_DELAY_MS = 300;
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
	private readonly requestDebug?: ModelRequestDebug;
	private readonly resources: Resources;
	/** 算 prompt_cache_key 用的盐：同一个数据目录恒定，不同数据目录不同。 */
	private readonly cacheSalt: string;
	private readonly comparisons = new CacheComparisons();
	/** 只供成员环和手动整理提示。热读不查单元清单；实际发送始终按实际范围重新验证。 */
	private readonly hotUsage = new Map<string, {
		key: string; through: number; usedTokens: number; canOptimize: boolean;
		parts: ReturnType<Optimizer['usageParts']>; imagesUntil: number; appendable: boolean;
		tool?: { requestId: number; output: string; tokens: number };
	}>();
	private readonly active = new Map<string, IActiveRun>();
	private readonly compaction: CompactionSchedule;
	private readonly activities = new Map<string, IMemberActivity>();
	/** 每个成员没看过的内容估算的 token，以及算到了哪一条。看到的位置变了就重算。 */
	private readonly backlogs = new Map<string, { seenThrough: number; throughItemId: number; tokens: number; images?: boolean }>();
	private started = false;
	private readonly storageFaults = new Map<string, number>();
	private readonly scheduled: ScheduledRetries;
	private readonly wakeBacklogs = new Map<string, { seenThrough: number; throughItemId: number; tokens: number; images?: boolean }>();
	private unsubscribe: (() => void) | undefined;
	/** 更新重启确认期间暂停开始新的运行；已经开始的运行和后台任务继续跑完。 */
	private restartBarrier: { readonly snapshotId: string; readonly expiresAt: number; readonly timer: NodeJS.Timeout } | undefined;
	/** 缓存过期前整理：成员持久化机会的进程内副本。 */
	private readonly idleStates = new Map<string, IIdleState>();
	private idleTimer: NodeJS.Timeout | undefined;
	/** 整理和冷却计时共用一个时钟，测试里可以拨。 */
	private readonly now: () => number;

	private readonly memberFiles: MemberFileOperations | undefined;
	private readonly log: RuntimeLog | undefined;
	private readonly secrets: Secrets;

	constructor(
		db: Database, events: EventHub, members: Members, timeline: Timeline, context: ContextBuilder, optimizer: Optimizer,
		executor: ToolExecutor, snapshots: ContextSnapshots, models: ModelConfig, client: IModelClient, resources: Resources, cacheSalt: string,
		now: () => number = Date.now, memberFiles?: MemberFileOperations, log?: RuntimeLog, secrets = Secrets.temporary(), requestDebug?: ModelRequestDebug,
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
		this.requestDebug = requestDebug;
		this.resources = resources;
		this.cacheSalt = cacheSalt;
		this.now = now;
		this.memberFiles = memberFiles;
		this.log = log;
		this.secrets = secrets;
		this.compaction = new CompactionSchedule(db, events, now, memberId => this.scheduled.checkMember(memberId));
		this.scheduled = new ScheduledRetries(db, events, now, () => this.started && !this.restartBarrier,
			(memberId, now, appointment) => this.reminder(memberId, undefined, now, appointment));
	}

	/** 开始调度：先处理启动前留下的唤醒，之后每当时间线有新内容就检查是否要开始运行。 */
	start(beforeDispatch?: () => void): void {
		if (this.started) return;
		const members = this.members.list();
		this.storageFaults.clear();
		// 中断的任务与缺失的工具结果在放开调度前写入。
		const resumable = this.recoverRuns();
		this.executor.recover();
		this.timeline.repairUnseenToolResults();
		for (const member of members) {
			if (member.type !== 'ai' || member.deleted) continue;
			this.optimizer.estimates.changed(member);
			this.compaction.restore(member.memberId);
			const idle = this.db.get<{ value: string | null }>('SELECT idle_compaction_json AS value FROM member_states WHERE member_id = ?', member.memberId)?.value;
			if (idle) this.idleStates.set(member.memberId, JSON.parse(idle));
		}
		beforeDispatch?.();
		this.started = true;
		for (const row of resumable) {
			if (row.phase === 'tools') this.timeline.ensureToolResults(row.memberId, row.requestId!);
			this.activate(row.memberId, row.kind, row.runId, row.startedAt, row.waitedMs, this.runBody(row.memberId, row.kind, row.reason), row.reason === 'idle');
		}
		this.unsubscribe = this.events.subscribe(item => {
			if (item.event.type === 'timeline.appended') this.recordWake(item.event.memberId, item.event.itemIds);
			else if (item.event.type === 'timeline.updated') {
				this.hotUsage.delete(item.event.memberId);
				this.backlogs.delete(item.event.memberId);
				this.wakeBacklogs.delete(item.event.memberId);
			}
			// 开关、K、M 改了：计时已经超过新的 K 的，机会作废。
			else if (item.event.type === 'member.changed') {
				this.modelSettingsChanged(item.event.memberId);
				this.noteSettings(item.event.memberId);
			} else if (item.event.type === 'models.changed') {
				for (const member of this.members.list()) if (member.type === 'ai') this.modelSettingsChanged(member.memberId);
			} else if (item.event.type === 'scheduledRetry.changed') this.scheduled.arm();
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
		for (const member of members) {
			this.noteSettings(member.memberId);
			this.recordWake(member.memberId);
		}
		this.scheduled.checkDue();
		this.checkIdleCompaction();
	}

	private modelSettingsChanged(memberId: string): void {
		this.hotUsage.delete(memberId);
		const member = this.members.get(memberId);
		if (!member || member.type !== 'ai') return;
		this.optimizer.estimates.changed(member);
		this.backlogs.delete(memberId);
		this.wakeBacklogs.delete(memberId);
	}

	/** 彻底删除成员时释放上下文和调度状态。 */
	forget(memberId: string): void {
		this.hotUsage.delete(memberId);
		this.comparisons.forget(memberId);
		this.snapshots.forget(memberId);
		this.context.forget(memberId);
		this.optimizer.forget(memberId);
		this.backlogs.delete(memberId);
		this.wakeBacklogs.delete(memberId);
		this.storageFaults.delete(memberId);
		this.idleStates.delete(memberId);
		this.compaction.remove(memberId);
	}

	/** 先关闭调度入口，进程清理期间仍允许当前步骤提交。 */
	stopDispatch(): void {
		this.started = false;
		this.hotUsage.clear();
		this.clearRestartBarrier();
		this.scheduled.close();
		this.unsubscribe?.();
		clearInterval(this.idleTimer);
		this.idleTimer = undefined;
	}

	/** 中止活动，保留退出前已提交的阶段。 */
	async shutdown(): Promise<void> {
		this.stopDispatch();
		this.compaction.close();
		for (const run of this.active.values()) {
			if (!run.stopCode) run.shuttingDown = true;
			this.abort(run, '运行时退出');
		}
		await this.idle();
		this.idleStates.clear();
		// 正常退出前也补一次：不把缺结果留给下次启动。
		this.timeline.repairUnseenToolResults();
	}

	/**
	 * 更新重启确认开始：暂停开始新的运行，返回这次确认的有效期。
	 * 已经开始的运行和后台任务不受影响；收到的消息照常入队。重复调用会作废上一次的确认。
	 */
	beginRestartBarrier(snapshotId: string, ttlMs = RESTART_BARRIER_MS): number {
		this.clearRestartBarrier();
		const expiresAt = this.now() + ttlMs;
		const timer = setTimeout(() => {
			if (this.restartBarrier?.snapshotId !== snapshotId) return;
			this.restartBarrier = undefined;
			this.resumeAfterRestartBarrier();
		}, ttlMs);
		timer.unref();
		this.restartBarrier = { snapshotId, expiresAt, timer };
		this.scheduled.close();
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
		if (barrier.expiresAt <= this.now()) {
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
			if (member.type === 'ai' && !member.deleted) this.scheduled.checkMember(member.memberId);
		}
		this.scheduled.checkDue();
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
		return this.db.transaction(() => {
			const member = this.members.setPaused(memberId, true);
			this.db.run('UPDATE member_states SET pending_resume = 0 WHERE member_id = ?', memberId);
			this.stopActive(memberId, 'paused', '已暂停');
			return member;
		});
	}

	/** 中止已删除成员的运行并等待收尾。 */
	async stop(memberId: string): Promise<void> {
		const run = this.active.get(memberId);
		this.db.transaction(() => {
			this.scheduled.remove(memberId);
			this.db.run('UPDATE member_states SET pending_resume = 0, idle_compaction_json = NULL WHERE member_id = ?', memberId);
			this.stopActive(memberId, 'deleted', '成员被删除');
		});
		await run?.done;
	}

	private stopActive(memberId: string, code: RunStopReason, message: string): void {
		this.db.run(`UPDATE runs SET stop_reason = ?, error = ? WHERE member_id = ? AND status = 'running' AND stop_reason IS NULL`, code, message, memberId);
		const run = this.active.get(memberId);
		if (run) this.db.afterCommit(() => {
			run.stopCode ??= code;
			this.abort(run, message);
		});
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
		if (!this.started) return;
		this.compaction.restore(memberId);
		this.recordWake(memberId);
	}

	/** 恢复暂停：有要处理的内容，或者暂停时停在了工具结果上，就开始运行。 */
	resume(memberId: string): IMember {
		return this.db.transaction(() => {
			const previous = this.members.requireAi(memberId);
			const member = this.members.setPaused(memberId, false);
			if (previous.paused) this.db.run('UPDATE member_states SET pending_resume = 1 WHERE member_id = ?', memberId);
			if (previous.paused) this.db.afterCommit(() => this.reminder(memberId));
			return member;
		});
	}

	retry(memberId: string, expectedRunId?: number): void {
		this.members.requireAi(memberId);
		if (!this.reminder(memberId, expectedRunId ?? null)) throw invalid(this.retryEligibility(memberId).problem ?? '当前无法立即重试');
	}

	scheduledRetry(memberId: string): IScheduledRetry | null {
		return this.scheduled.get(memberId);
	}

	setScheduledRetry(memberId: string, minutes: number, revision: string | null) {
		if (this.members.requireAi(memberId).deleted) throw notFound('成员已删除');
		return this.scheduled.set(memberId, minutes, revision, () => {
			if (!this.retryEligibility(memberId).canSchedule) throw invalid('成员当前没有可定时重试的工作');
		});
	}

	cancelScheduledRetry(memberId: string, revision: string): void {
		this.members.requireAi(memberId);
		this.scheduled.cancel(memberId, revision);
	}

	checkScheduledRetries(): void {
		this.scheduled.checkDue();
	}

	retryEligibility(memberId: string) {
		const member = this.members.get(memberId);
		const stopped = this.stopReason(memberId);
		const canSchedule = !!member && member.type === 'ai' && !member.deleted && !member.paused && !this.active.has(memberId)
			&& !!stopped && this.hasRetryWork(memberId, stopped.runId);
		const problem = !this.started ? '运行时尚未开始调度' : this.restartBarrier ? '正在确认更新'
			: this.storageFaults.has(memberId) ? '运行状态写入失败，请在存储恢复后重启运行时'
			: !canSchedule ? '成员当前没有可重试的工作'
			: this.memberFiles?.isBlocked(memberId) ? '成员文件操作尚未完成'
			: this.cooldown(memberId)?.blocksReplies ? '上下文整理冷却中，请等待冷却结束或手动整理上下文' : null;
		return { runId: stopped?.runId ?? null, canRetry: problem === null, canSchedule, problem };
	}

	private latestResponseId(memberId: string): number | undefined {
		return this.db.get<{ id: number }>("SELECT run_id AS id FROM runs WHERE member_id = ? AND kind = 'response' ORDER BY run_id DESC LIMIT 1", memberId)?.id;
	}

	private hasRetryWork(memberId: string, runId?: number): boolean {
		if (this.hasPendingWake(memberId) || this.stoppedOnToolResults(memberId)) return true;
		return !!this.db.get(`SELECT 1 FROM runs run JOIN member_states state ON state.member_id = run.member_id
			WHERE run.run_id = ? AND run.member_id = ? AND run.input_through_item_id > state.seen_through_item_id`, runId ?? 0, memberId);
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
	stopReason(memberId: string): { readonly runId: number; readonly status: 'failed' | 'interrupted'; readonly error: string; readonly issue?: IRunIssue; readonly retryAfterAt?: number | null } | undefined {
		const fault = this.storageFaults.get(memberId);
		if (fault !== undefined) return { runId: fault, status: 'interrupted', error: '运行状态写入失败，请在存储恢复后重启运行时', issue: { code: 'storage_fault' } };
		const last = this.db.get<{ status: RunStatus; error: string | null; runId: number; stopCode: RunStopReason | LocalRunFailure | null; legacyWake: number | null; lastRequest: string | null; startReason: RunStartReason | null }>(`
			SELECT status, error, run.run_id AS runId, stop_reason AS stopCode, start_reason AS startReason, ${LAST_REQUEST_ISSUE} AS lastRequest,
				(SELECT legacy_wake_boundary FROM member_states WHERE member_id = run.member_id) AS legacyWake
			FROM runs run WHERE member_id = ? AND kind = 'response' AND status <> 'running' ORDER BY run_id DESC LIMIT 1
		`, memberId);
		if (!last) return undefined;
		if (last.status !== 'failed' && last.status !== 'stopped') return undefined;
		const issue = runIssue(last.status, last.stopCode, last.lastRequest ? JSON.parse(last.lastRequest) : undefined, last.legacyWake !== null);
		if (last.status === 'failed') {
			const retryAfterAt = runRetryAfter(this.db, last.runId);
			const error = issue?.code === 'position_unknown' ? runIssueText(issue)! : (last.startReason ? last.error : null) ?? runIssueText(issue) ?? '运行出错';
			return { runId: last.runId, status: 'failed', error, ...(issue && { issue }), ...(retryAfterAt !== undefined && { retryAfterAt }) };
		}
		const interrupted = last.stopCode === 'result_unknown' || last.stopCode === 'recovery_incomplete' || last.stopCode === 'sdk_stopped'
			|| last.stopCode === 'deleted' && this.hasRetryWork(memberId, last.runId) || this.stoppedOnToolResults(memberId);
		if (!interrupted) return undefined;
		const interruption = issue ?? { code: 'tool_results' as const };
		const error = issue?.code === 'position_unknown' || last.stopCode === 'deleted' ? runIssueText(interruption)!
			: (last.startReason ? last.error : null) ?? (last.stopCode === 'result_unknown' ? UNKNOWN_UPSTREAM : runIssueText(interruption) ?? '运行已停止');
		return { runId: last.runId, status: 'interrupted', error, issue: interruption };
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
		const cache: CacheTotals = {};
		for (const item of groups) addCacheTotals(cache, item);
		return {
			...totals, ...cache, failedRequests: usageFailedCount(this.db, query.memberId, query.since, query.until),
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
		const outcome = state?.outcome;
		return { ...member.idleCompaction, chance: state?.chance ?? false, idleSince,
			outcome: outcome?.kind === 'compacted' ? { ...outcome, error: outcome.status === 'failed' ? '整理失败' : null } : outcome ?? null };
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
				if (this.scheduled.checkMember(memberId) !== false) continue;
				this.db.transaction(() => {
					this.spend(memberId, { kind: 'compacted', status: null, error: null });
					this.launch(memberId, 'optimization', 'idle');
				});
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

	/**
	 * 成员的缓存过期前整理设置变了：记下新的。计时已经达到新的 K 时这次机会作废，不再整理：
	 * 超过 K 分钟后才打开开关、调阈值或调小 K，都不会触发整理；把 K 调大则按新的 K 接着等。
	 */
	private noteSettings(memberId: string): void {
		const state = this.idleStates.get(memberId);
		const member = this.members.get(memberId);
		if (!member || member.deleted) {
			this.idleStates.delete(memberId);
			this.compaction.remove(memberId);
			return;
		}
		if (member.type !== 'ai') return;
		this.compaction.restore(memberId);
		if (!state) return;
		const previous = state.settings;
		const settings = member.idleCompaction;
		if (settings.enabled === previous.enabled && settings.tokens === previous.tokens && settings.idleMinutes === previous.idleMinutes) return;
		this.saveIdle(memberId, { ...state, settings });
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
		this.saveIdle(memberId, { ...state, chance: false, idleSince: undefined, outcome });
		this.events.emit({ type: 'idleCompaction.changed', memberId });
	}

	private saveIdle(memberId: string, state: IIdleState): void {
		this.db.run('UPDATE member_states SET idle_compaction_json = ? WHERE member_id = ?', JSON.stringify(state), memberId);
		this.db.afterCommit(() => this.idleStates.set(memberId, state));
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
		const snapshot = this.snapshots.current(member);
		const units = this.context.unitInfos(member.memberId, snapshot.memoryReplay);
		if (this.optimizer.inputTokens(member, snapshot.prefix, units, snapshot.tools) < settings.tokens) return 'below';
		if (!this.optimizer.canOptimize(member.memberId, windowOf(model), units)) return 'nothing';
		return undefined;
	}

	/** 手动压缩一轮。运行中、历史太少、全是最近的内容时拒绝。 */
	optimize(memberId: string): void {
		this.memberFiles?.assertReady(memberId);
		// 手动操作不依赖 UI 的短期资源元数据。
		this.hotUsage.delete(memberId);
		const problem = this.contextUsage(memberId).optimizeProblem;
		if (problem) throw invalid(problem);
		if (!this.started) throw invalid('运行时尚未开始调度');
		if (this.restartBarrier) throw invalid('正在确认更新，暂时无法整理上下文');
		if (this.storageFaults.has(memberId)) throw invalid('运行状态写入失败，请在存储恢复后重启运行时');
		this.launch(memberId, 'optimization', 'manual');
	}

	/**
	 * 现在如果请求一次，会发给上游的上下文。和正常请求前一样拼上下文和工具，
	 * 但不建 model_requests、不写时间线、不调用上游；只用于网页端排查。
	 * 沙箱还在检查时和请求前一样先等检查完。复用请求前的快照决策，并模拟即将追加的说明及编号。
	 * 缺少快照时临时构建，已有快照时按当前输入检查需要刷新的块。所有预览结果都留在内存里。
	 */
	async contextPreview(memberId: string): Promise<IContextPreview> {
		this.hotUsage.delete(memberId);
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
		const base = this.context.build(memberId, undefined, snapshot.memoryReplay);
		const built = { ...base, units: [...base.units, ...this.context.previewNotices(memberId, snapshot)] };
		const input = this.context.input(prefix, built);
		const kinds = this.context.inputKinds(built);
		if (kinds.length !== input.length) throw new Error(`上下文预览的输入类型数量不一致：${kinds.length} 个类型，${input.length} 项输入`);
		// 正常请求会按当前模型能不能看图处理图片。预览用同一套判定，但只写成占位：不读图片内容、不产生 base64。
		const previewInput = this.resources.describe(input, model?.entry.vision, false, built.metadata);
		// 逐项分配只服务本次预览；图片尺寸和整组用量沿用同一份快照，不从展示占位估算。
		const tokens = prefix.map(estimateItemTokens);
		for (const unit of built.units) {
			const measured = unit.tokens.images ? this.resources.describe(unit.input, model?.entry.vision, true, built.metadata) : unit.input;
			for (const value of itemEstimates(measured, unit.tokens.usage, unit.number !== null)) tokens.push(value);
		}
		const entries = previewInput.map((value, index) => ({ value, kind: kinds[index] ?? 'other', tokens: tokens[index]! }));
		// 模型配置不可用不影响这份快照；model 和 prompt_cache_key 照样保留。
		const requestBase = model ? this.requestBase(member, model) : {
			connection: { baseUrl: '', apiKey: '' }, model: member.model?.model ?? '', reasoningEffort: this.effectiveReasoning(member, this.models.defaultReasoning()),
			promptCacheKey: cacheKeyFor(this.cacheSalt, member.memberId),
			...serviceTierOption(member),
		};
		// 校准值走上下文用量的同一条路（和成员页的环同一个数），不是只在整份估算上乘个比值。
		const measured = this.optimizer.measured(member, prefix, built.units, snapshot.tools);
		return describeContextPreview(memberId, member.name, Date.now(), requestBase, entries, snapshot.tools, measured, model && windowOf(model));
	}

	/** 上下文用量，以及现在能不能手动压缩。 */
	contextUsage(memberId: string): IContextUsageInfo {
		const member = this.members.requireAi(memberId);
		const contextWindow = this.contextWindow(member);
		const snapshot = this.snapshots.current(member);
		const prefix = this.context.prefix(member, snapshot);
		const through = this.timeline.latestItemId(memberId);
		const reusable = this.started && !this.db.inTransaction;
		// 快照可以包含来自配置、记忆文件和终端的未落库变更，不能仅用事件序号判断。
		const key = fingerprint([contextWindow, prefix, snapshot.memory, snapshot.tools, snapshot.notices, [...snapshot.memoryReplay]]);
		let state = reusable ? this.hotUsage.get(memberId) : undefined;
		if (!state || state.key !== key || state.through !== through || state.imagesUntil <= Date.now()) {
			const units = [...this.context.unitInfos(memberId, snapshot.memoryReplay), ...this.context.previewNotices(memberId, snapshot)];
			const measured = this.optimizer.measured(member, prefix, units, snapshot.tools);
			const pending = this.activities.get(memberId)?.phase === 'tools'
				? units.findLast(u => u.kind === 'request') : undefined;
			state = { key, through, usedTokens: measured.tokens,
				tool: pending?.number && pending.requestId && pending.tokens.output ? {
					requestId: pending.requestId, output: pending.tokens.output.digest, tokens: pending.tokens.toolCalls,
				} : undefined, parts: this.optimizer.usageParts(member, prefix, units, snapshot, measured.fixed),
				canOptimize: this.optimizer.canOptimize(memberId, contextWindow, units), appendable: !snapshot.notices.length,
				imagesUntil: units.some(u => u.tokens.images) ? Date.now() + 1000 : Infinity };
			if (reusable) this.hotUsage.set(memberId, state);
		}
		const usage = { usedTokens: state.usedTokens, categories: distribute(state.parts, state.usedTokens) };
		const { incoming, toolCalls, outputs, summaries } = usage.categories;
		const historyTokens = incoming + toolCalls + outputs + summaries;
		const minHistory = Math.min(MANUAL_MIN_HISTORY, Math.floor(contextWindow * MANUAL_MIN_RATIO));
		const optimizeProblem = this.active.has(memberId) ? '正在运行，请在运行结束后再压缩'
			: historyTokens < minHistory ? `历史内容 ${kilo(historyTokens)}，达到 ${kilo(minHistory)} 后才能压缩`
				: !state.canOptimize ? '均为最近的内容，无法压缩' : null;
		return { contextWindow, ...usage, historyTokens, optimizeProblem };
	}

	/**
	 * 最近的运行。给了 endedAfter（毫秒）时只返回在这之后（含）结束的，进行中的不返回：
	 * 网页端按时间线已加载的第一条内容取，运行不可能在第一条内容之前结束；进行中的那次由活动推送（见 IMemberActivity.run）。
	 */
	list(memberId: string, limit = 50, endedAfter?: number): IRun[] {
		const ended = endedAfter === undefined ? '' : ' AND run.ended_at IS NOT NULL AND run.ended_at >= ?';
		return this.db.all<RunAggregates & {
			runId: number; memberId: string; kind: RunKind; status: RunStatus; error: string | null; startReason: RunStartReason | null; stopCode: RunStopReason | LocalRunFailure | null;
			recoveredOptimizationCount: number; recoveredOptimizationRetries: number; recoveredOptimizationDetails: number;
			lastId: number | null; lastKind: RunKind | null; lastStatus: RunStatus | null; category: string | null;
			retryReason: string | null; attemptCount: number | null; retryAfterAt: number | null;
			startedAt: number; endedAt: number | null; waitedMs: number;
		}>(`
			WITH totals AS (
				SELECT run.run_id AS runId, run.member_id AS memberId, run.kind, run.status, run.error, run.start_reason AS startReason, run.stop_reason AS stopCode,
					run.started_at AS startedAt, run.ended_at AS endedAt, run.waited_ms AS waitedMs, ${RUN_AGGREGATES},
					COUNT(*) FILTER (WHERE ${RECOVERED_OPTIMIZATION}) AS recoveredOptimizationCount,
					COUNT(*) FILTER (WHERE ${RECOVERED_OPTIMIZATION} AND ${DETAIL_CANDIDATE}) AS recoveredOptimizationDetails,
					COALESCE(SUM(request.attempt_count - 1) FILTER (WHERE ${RECOVERED_OPTIMIZATION}), 0) AS recoveredOptimizationRetries,
					CASE WHEN run.status IN ('failed', 'stopped') THEN
						(SELECT MAX(request_id) FROM model_requests WHERE run_id = run.run_id) END AS lastId
				FROM runs run LEFT JOIN model_requests request ON request.run_id = run.run_id
				WHERE run.member_id = ?${ended} GROUP BY run.run_id ORDER BY run.run_id DESC LIMIT ?
			)
			SELECT totals.*, last.kind AS lastKind, last.status AS lastStatus, last.failure_category AS category,
				last.retry_reason AS retryReason, last.attempt_count AS attemptCount, last.retry_after_at AS retryAfterAt
			FROM totals LEFT JOIN model_requests last ON last.request_id = totals.lastId
			ORDER BY totals.runId DESC
		`, memberId, ...(endedAfter === undefined ? [] : [endedAfter]), Math.min(Math.max(limit, 1), 200)).map(({
			startReason, stopCode, recoveredOptimizationCount, recoveredOptimizationRetries, recoveredOptimizationDetails,
			lastId, lastKind, lastStatus, category, retryReason, attemptCount, retryAfterAt, ...row
		}) => {
			const issue = runIssue(row.status, stopCode, lastId !== null && lastKind && lastStatus
				? { kind: lastKind, status: lastStatus, category, retryReason, attemptCount } : undefined);
			return {
				...runTotals(row), error: startReason ? row.error : runIssueText(issue) ?? null,
				...(issue && { issue }),
				...(recoveredOptimizationCount > 0 && { recoveredOptimization: true as const, recoveredOptimizationRetries,
					hasRecoveredOptimizationDetails: recoveredOptimizationDetails > 0 }),
				...(retryReason === 'wait_too_long' && row.status === 'failed' && { retryAfterAt }),
			};
		});
	}

	private continuation(runId: number): IRunContinuation | undefined {
		return this.db.get<IRunContinuation>(`SELECT ${CONTINUATION_FIELDS} FROM run_continuations WHERE run_id = ?`, runId);
	}

	private validCheckpoint(kind: RunKind, state: IRunContinuation, request?: IRequestCheckpoint): boolean {
		const { phase, requestId, progress } = state;
		if (requestId !== null && (requestId !== request?.id || state.through !== request.through || kind === 'optimization' && request.kind !== kind)) return false;
		if (phase === 'completed') return kind === 'response'
			? requestId !== null && request?.kind === 'response' && request.status === 'completed' && !progress
			: requestId === null && request?.kind === 'optimization' && request.status === 'completed' && !progress;
		if (phase === 'failed') return request?.status !== 'running';
		if (phase === 'tools') return requestId !== null && request?.kind === 'response' && request.status === 'completed' && !progress
			&& this.timeline.forRequest(state.memberId, requestId).some(item => item.kind === 'model_output' && item.output.type === 'function_call');
		if (phase === 'calling') return false; // 已经进入调用，不重发。
		const saved = this.readOptimization(state);
		if (progress && !saved) return false;
		if (saved?.first && !this.db.get(`SELECT 1 FROM model_requests WHERE request_id = ? AND run_id = ? AND kind = 'optimization'
			AND status = 'completed' AND seen_through_item_id = ? AND provider = ? AND model = ?`,
			saved.first.requestId, state.runId, state.through, saved.first.sent.target.provider, saved.first.sent.target.model)) return false;
		if (phase === 'prepare') return requestId === null && !saved?.groups && request?.status !== 'running' && request?.status !== 'failed';
		if (phase === 'optimization_prepare') return requestId === null && !!saved && !saved.returned && request?.kind === 'optimization'
			&& (saved.groups ? request.status === 'failed' || request.status === 'completed' && saved.first?.requestId === request.id
				: request.status === 'completed');
		if (!request || requestId === null) return false;
		if (request.kind === 'optimization') {
			if (!saved?.groups || saved.requests[saved.proposalNumber - 1]?.requestId !== requestId) return false;
		} else if (saved) return false;
		const attempts = request.attempts;
		if (attempts === null || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > MAX_AUTOMATIC_RETRIES + 1) return false;
		if (phase === 'optimization_returned') return request.kind === 'optimization' && request.status === 'completed' && attempts > 0
			&& !!saved?.returned && !!saved.sent && sameModel(saved.sent.target, request);
		if (request.status !== 'running' || saved?.returned) return false;
		if (phase === 'request') return attempts === 0 && request.started === null;
		const wait = this.readWait(state);
		return phase === 'waiting' && !!wait && wait.attempt === attempts && Number.isSafeInteger(request.started);
	}

	private recoverRuns() {
		return this.db.transaction(() => {
			const rows = this.db.all<{ runId: number; memberId: string; kind: RunKind; reason: RunStartReason | null; startedAt: number; waitedMs: number; stopCode: RunStopReason | null; error: string | null; paused: number; deleted: number | null }>(`
				SELECT run.run_id AS runId, run.member_id AS memberId, run.kind, run.start_reason AS reason, run.started_at AS startedAt,
					run.waited_ms AS waitedMs, run.stop_reason AS stopCode, run.error, state.paused, member.deleted_at AS deleted
				FROM runs run JOIN members member ON member.member_id = run.member_id
				JOIN member_states state ON state.member_id = run.member_id WHERE run.status = 'running' ORDER BY run.run_id DESC`);
			const resumable: (typeof rows[number] & { phase: IRunContinuation['phase']; requestId: number | null })[] = [];
			for (const row of rows) {
				let continuation = this.continuation(row.runId);
				const request = this.db.get<IRequestCheckpoint & { error: string | null; reason: string | null }>(`
					SELECT request_id AS id, status, error, retry_reason AS reason, attempt_count AS attempts, attempt_started_at AS started,
						seen_through_item_id AS through, kind, provider, model FROM model_requests WHERE run_id = ? ORDER BY request_id DESC LIMIT 1`, row.runId);
				const requestMatches = continuation?.memberId === row.memberId && (continuation.requestId === null
					|| continuation.requestId === request?.id && continuation.through === request.through);
				const phase = requestMatches ? continuation?.phase : undefined;
				const stop = row.stopCode ?? (row.deleted !== null ? 'deleted' : row.paused && row.reason !== 'manual' ? 'paused' : null);
				const good = phase && continuation && this.validCheckpoint(row.kind, continuation, request);
				const legacyTools = !continuation && row.reason === null && row.kind === 'response' && request?.kind === 'response' && request.status === 'completed'
					&& this.timeline.forRequest(row.memberId, request.id).some(item => item.kind === 'model_output' && item.output.type === 'function_call');
				if (!stop && legacyTools && !this.db.get('SELECT 1 FROM run_continuations WHERE member_id = ?', row.memberId)) {
					this.db.run(`INSERT INTO run_continuations (member_id, run_id, request_id, phase, through_item_id)
						VALUES (?, ?, ?, 'tools', ?)`, row.memberId, row.runId, request.id, request.through);
					continuation = this.continuation(row.runId);
				}
				if (!stop && continuation && continuation.memberId === row.memberId && (legacyTools || good && phase !== 'completed' && phase !== 'failed' && phase !== 'calling')) {
					resumable.push({ ...row, phase: continuation.phase, requestId: continuation.requestId });
					continue;
				}
				const failed = !stop && (good && phase === 'failed' || !continuation && request?.status === 'failed');
				const completed = !stop && (good && phase === 'completed' || (!continuation && row.reason === null && request?.kind === 'response' && request.status === 'completed' && !legacyTools));
				const unknown = phase === 'calling' || (!phase && request?.status === 'running' && request.attempts !== 0);
				const code = stop ?? (failed ? 'failed' : completed ? null : request?.reason === 'stopped' ? 'sdk_stopped' : unknown ? 'result_unknown' : 'recovery_incomplete');
				const error = completed ? null : row.error ?? (failed ? request?.error ?? '运行出错' : code === 'sdk_stopped' ? SDK_STOPPED
					: code === 'paused' ? '已暂停' : code === 'deleted' ? '成员被删除'
					: unknown ? UNKNOWN_UPSTREAM : '运行中断，无法恢复处理阶段');
				this.db.run('UPDATE runs SET status = ?, stop_reason = ?, error = ?, ended_at = ? WHERE run_id = ?',
					completed ? 'completed' : failed ? 'failed' : 'stopped', code, error, this.now(), row.runId);
				this.db.run('DELETE FROM run_continuations WHERE run_id = ?', row.runId);
				if (row.kind === 'response' && completed) this.timeline.wakeRecoveredTasks(row.memberId);
				if (row.kind === 'response') {
					const through = requestMatches ? continuation?.through ?? request?.through : request?.through;
					if (request?.kind === 'response' && through !== undefined) this.db.run(`UPDATE member_states SET
						wake_consumed_through_item_id = MAX(wake_consumed_through_item_id, ?) WHERE member_id = ?`, through, row.memberId);
				}
				this.db.run(`UPDATE member_states SET idle_compaction_json = CASE
					WHEN ? = 'idle' THEN json_set(idle_compaction_json, '$.outcome.status', ?, '$.outcome.error', ?)
					WHEN json_extract(idle_compaction_json, '$.chance') = 1 THEN json_set(idle_compaction_json, '$.idleSince', ?)
					ELSE idle_compaction_json END WHERE member_id = ? AND json_valid(idle_compaction_json)`,
					row.reason, completed ? 'completed' : failed ? 'failed' : 'stopped', error, this.now(), row.memberId);
				this.events.emit({ type: 'run.changed', memberId: row.memberId, runId: row.runId });
			}
			recoverRequestAttempts(this.db, write => this.writeAttempt(undefined, write));
			const requests = this.db.run(`UPDATE model_requests SET status = 'stopped', retry_reason = 'runtime_interrupted', error = '运行时退出时中断', ended_at = ?
				WHERE status = 'running' AND NOT EXISTS (SELECT 1 FROM run_continuations WHERE request_id = model_requests.request_id)`, this.now()).changes;
			const runs = rows.length - resumable.length;
			if (runs || requests) this.db.afterCommit(() => this.log?.write('database.recovered', { runs, requests }));
			return resumable;
		});
	}

	/** 到达事件能登记积压机会。设置变化与启动时生成的说明没有事件边界。 */
	private recordWake(memberId: string, itemIds?: readonly number[]): void {
		const state = this.db.get<{ checked: number; consumed: number; pending: number | null }>(`SELECT backlog_checked_through_item_id AS checked,
			MAX(seen_through_item_id, wake_consumed_through_item_id) AS consumed, pending_backlog_through_item_id AS pending
			FROM member_states WHERE member_id = ?`, memberId);
		const member = this.members.get(memberId);
		if (!state || !member || member.type !== 'ai' || member.deleted) return;
		const candidates = itemIds ? [...this.timeline.getMany(memberId, itemIds).values()] : undefined;
		const hot = this.hotUsage.get(memberId);
		// 已提交的纯未读追加不改变此前可处理的组。工具结果只修正当前请求单元，其余结构变化下次按需重建。
		if (hot && candidates && itemIds) {
			const appended = hot.appendable && itemIds.length === candidates.length && candidates.every(item => item.itemId > hot.through && item.contextState === 'visible');
			const tool = hot.tool;
			if (appended && tool && candidates.every(item => item.kind === 'tool_result' && item.requestId === tool.requestId)) {
				const next = this.context.resultDelta(memberId, tool.requestId, tool.output);
				if (!next) this.hotUsage.delete(memberId);
				else {
					hot.usedTokens += next.toolCalls - tool.tokens;
					hot.parts.toolCalls += next.toolCalls - tool.tokens;
					tool.tokens = next.toolCalls;
					for (const id of itemIds) hot.through = Math.max(hot.through, id);
					if (next.images) hot.imagesUntil = Math.min(hot.imagesUntil, Date.now() + 1000);
				}
			} else if (appended && candidates.every(isIncoming)) {
				for (const item of candidates) {
					const { tokens, images } = this.context.incomingSize(memberId, item);
					hot.parts.incoming += tokens;
					hot.usedTokens += tokens;
					hot.through = Math.max(hot.through, item.itemId);
					if (images) hot.imagesUntil = Math.min(hot.imagesUntil, Date.now() + 1000);
				}
			} else this.hotUsage.delete(memberId);
		}
		const eligible = (item: TimelineItem) => item.kind !== 'change_notice' && item.kind !== 'plan' && item.kind !== 'tool_result'
			&& !(item.kind === 'task_result' && item.task.recoveredOnStartup) && this.context.incomingTokens(memberId, item) > 0;
		let latest = 0;
		if (candidates) {
			for (const item of candidates) if (eligible(item)) latest = Math.max(latest, item.itemId);
		} else {
			const last = this.db.get<{ id: number | null }>(`SELECT MAX(item_id) AS id FROM timeline_items WHERE member_id = ? AND item_id > ?
				AND context_state = 'visible' AND kind IN ('message', 'group_event', 'task_result', 'terminal_event', 'external_event', 'user_input', 'reminder')
				AND NOT (kind = 'task_result' AND json_valid(payload_json) AND json_extract(payload_json, '$.status') = 'interrupted')`, memberId, Math.max(state.checked, state.consumed));
			latest = last?.id ?? 0;
		}
		if (latest > Math.max(state.checked, state.consumed)) {
			const tokens = state.pending ? 0 : this.unseenTokens(memberId, state.consumed, true);
			this.db.run(`UPDATE member_states SET backlog_checked_through_item_id = ?, pending_backlog_through_item_id =
				COALESCE(pending_backlog_through_item_id, ?) WHERE member_id = ?`, latest,
				tokens >= this.contextWindow(member) * BACKLOG_RATIO ? latest : null, memberId);
		}
		this.scheduled.checkMember(memberId);
	}

	private reminder(memberId: string, expectedRunId?: number | null, now = this.now(), appointment = this.scheduled.get(memberId)): boolean {
		if (!this.started || this.restartBarrier) return false;
		const due = appointment?.dueAt;
		if (expectedRunId === undefined && this.active.has(memberId) && (due === undefined || due > now)) return false;
		return this.db.transaction(() => {
			const member = this.members.get(memberId);
			if (!member || member.type !== 'ai' || member.deleted) return false;
			const scheduled = this.scheduled.consume(memberId, now, appointment);
			if (this.active.has(memberId) || this.storageFaults.has(memberId) || member.paused || this.memberFiles?.isBlocked(memberId)) return false;
			const eligibility = expectedRunId !== undefined || scheduled ? this.retryEligibility(memberId) : undefined;
			if (expectedRunId != null && eligibility?.runId !== expectedRunId) {
				throw new RuntimeError('retry_conflict', '停止的运行已变更，请刷新后再试', 409);
			}
			if (expectedRunId !== undefined && !eligibility?.canRetry) return false;
			const state = this.compaction.get(memberId);
			const cooling = this.compaction.until(memberId);
			if (cooling && state.blocksReplies) return false;
			const wake = this.db.get<{ consumed: number; pending: number | null; resume: number }>(`
				SELECT MAX(seen_through_item_id, wake_consumed_through_item_id) AS consumed, pending_backlog_through_item_id AS pending, pending_resume AS resume
				FROM member_states WHERE member_id = ?`, memberId)!;
			const normal = this.timeline.hasUnconsumedWake(memberId) || (wake.pending ?? 0) > wake.consumed;
			const resume = wake.resume && this.hasRetryWork(memberId, this.latestResponseId(memberId));
			const blocked = state.blockedThrough && state.blockedThrough > this.seenThrough(memberId) ? state.blockedThrough : undefined;
			const stop = blocked && state.blockedRunId ? this.stopReason(memberId) : undefined;
			const blockStillCurrent = blocked && (state.blockedRunId === undefined || state.blockedRunId === stop?.runId);
			const released = state.ready && blockStillCurrent;
			const expired = !cooling && !state.recovered && (released || state.until && (blockStillCurrent || this.timeline.hasWakeBefore(memberId, state.until, wake.consumed)));
			const reason = expectedRunId !== undefined ? 'retry' : resume ? 'resume' : scheduled && eligibility?.canRetry ? 'scheduled_retry'
				: normal ? 'wake' : expired ? 'compaction_recovery' : undefined;
			if (!reason) {
				if (wake.resume) this.db.run('UPDATE member_states SET pending_resume = 0 WHERE member_id = ?', memberId);
				return false;
			}
			if (cooling) {
				const snapshot = this.snapshots.current(member);
				const units = this.context.unitInfos(memberId, snapshot.memoryReplay);
				if (this.optimizer.inputTokens(member, snapshot.prefix, units, snapshot.tools) >= this.contextWindow(member) * OPTIMIZE_RATIO) {
					this.compaction.defer(memberId);
					return false;
				}
			}
			const through = this.timeline.latestItemId(memberId);
			if (expired) this.compaction.claim(memberId, through);
			this.launch(memberId, 'response', reason, through);
			return true;
		});
	}

	private runBody(memberId: string, kind: RunKind, reason: RunStartReason | null) {
		if (kind === 'response') return (runId: number, signal: AbortSignal) => this.respond(memberId, runId, signal);
		if (reason === 'idle') return (runId: number, signal: AbortSignal) => this.optimizeWhenIdle(memberId, runId, signal);
		if (reason === 'after_run') return async (runId: number, signal: AbortSignal) => { await this.optimizeRounds(runId, memberId, signal, 'after_run'); };
		return (runId: number, signal: AbortSignal) => this.optimizeManually(memberId, runId, signal);
	}

	private launch(memberId: string, kind: RunKind, reason: RunStartReason, through = this.timeline.latestItemId(memberId)): void {
		if (this.restartBarrier || this.active.has(memberId) || this.storageFaults.has(memberId)) return;
		const startedAt = this.now();
		this.db.transaction(() => {
			if (kind === 'optimization') this.scheduled.consume(memberId, startedAt);
			const runId = this.db.run(`INSERT INTO runs (member_id, kind, status, started_at, start_reason, input_through_item_id) VALUES (?, ?, 'running', ?, ?, ?)`,
				memberId, kind, startedAt, reason, through).lastId;
			this.db.run(`INSERT INTO run_continuations (member_id, run_id, phase, through_item_id) VALUES (?, ?, 'prepare', ?)`, memberId, runId, through);
			if (kind === 'response') this.claimWake(memberId, through);
			if (reason !== 'idle') this.saveIdle(memberId, { chance: true, settings: this.members.get(memberId)?.idleCompaction ?? DEFAULT_IDLE_COMPACTION, idleSince: undefined, outcome: undefined });
			this.db.afterCommit(() => this.activate(memberId, kind, runId, startedAt, 0, this.runBody(memberId, kind, reason), reason === 'idle'));
			this.events.emit({ type: 'run.changed', memberId, runId });
		});
	}

	private claimWake(memberId: string, through: number): void {
		this.db.run(`UPDATE member_states SET wake_consumed_through_item_id = MAX(wake_consumed_through_item_id, ?), pending_resume = 0,
			pending_backlog_through_item_id = CASE WHEN pending_backlog_through_item_id > ? THEN pending_backlog_through_item_id END
			WHERE member_id = ?`, through, through, memberId);
	}

	private activate(memberId: string, kind: RunKind, runId: number, startedAt: number, waitedMs: number,
		body: (runId: number, signal: AbortSignal) => Promise<void>, fromIdle: boolean): void {
		const run: IActiveRun = { runId, startedAt, waitedMs, kind, controller: new AbortController(), approvalWaits: new ApprovalWaits(this.now), done: Promise.resolve(), fromIdle };
		this.active.set(memberId, run);
		run.done = this.execute(memberId, run, body).then(({ status }) => {
			this.active.delete(memberId);
			if (run.shuttingDown) return;
			if (!this.started || this.scheduled.checkMember(memberId) !== false) return;
			if (kind === 'response' && status === 'completed' && this.shouldOptimizeAfterRun(memberId)) this.launch(memberId, 'optimization', 'after_run');
		}).catch(() => {
			this.active.delete(memberId);
			this.storageFaults.set(memberId, runId);
			this.log?.write('database.run_write_failed', { memberId, runId });
			console.error('保存运行状态失败，运行编号', runId);
			this.events.emit({ type: 'run.changed', memberId, runId });
		});
	}

	private async execute(memberId: string, run: IActiveRun, body: (runId: number, signal: AbortSignal) => Promise<void>): Promise<{ status: Exclude<RunStatus, 'running'>; error: string | null }> {
		await Promise.resolve();
		const { runId, kind, startedAt } = run;
		this.setActivity(memberId, {
			runStartedAt: startedAt, phase: kind === 'optimization' ? 'optimizing' : 'model', calls: [], output: null, optimizationRequest: null, optimizationRequests: [],
			run: this.runStats(runId, kind, startedAt), since: startedAt,
		});
		let status: Exclude<RunStatus, 'running'> = 'completed';
		let error: string | null = null;
		let localFailure: LocalRunFailure | undefined;
		try {
			const state = this.continuation(runId);
			if (!state || state.memberId !== memberId || !this.validCheckpoint(kind, state, this.lastCheckpoint(runId))) throw new RecoveryProofError();
			const wait = state.progress ? this.readWait(state) : undefined;
			if (wait && state?.requestId != null) {
				const requestId = state.requestId;
				const attempt = this.requestRetryCount(requestId) + 1;
				this.changeActivity(memberId, { phase: 'optimizing', calls: [] });
				this.requestActivity(memberId, { requestId, attempt, retry: { at: wait.decision.nextAt, maxRetries: wait.decision.maxRetries, category: wait.category } });
				await waitForRetry(wait.decision.nextAt, run.controller.signal, this.now);
			}
			await body(runId, run.controller.signal);
		} catch (caught) {
			if (caught instanceof RunWriteError) {
				this.setActivity(memberId, undefined);
				throw caught;
			}
			if (caught instanceof RecoveryProofError) {
				status = 'stopped';
				run.stopCode = 'recovery_incomplete';
				error = caught.message;
			} else if (run.controller.signal.aborted) {
				status = 'stopped';
				error = run.stopReason ?? '已暂停';
			} else {
				status = 'failed';
				localFailure = localRunFailure(caught);
				if (!(caught instanceof ModelError || caught instanceof RequestPreparationError)) console.error(caught);
				error = errorText(caught);
			}
		}
		this.setActivity(memberId, undefined);
		const waited = run.waitedMs + run.approvalWaits.waitedMs();
		this.db.transaction(() => {
			const state = this.continuation(runId);
			if (this.started && !this.restartBarrier) this.scheduled.consume(memberId, this.now());
			if (run.shuttingDown && state && state.phase !== 'completed' && state.phase !== 'failed') {
				this.db.run('UPDATE runs SET waited_ms = ? WHERE run_id = ?', waited, runId);
				return;
			}
			if (state?.requestId != null) {
				const unfinished = this.db.get("SELECT 1 FROM model_requests WHERE request_id = ? AND run_id = ? AND status = 'running'", state.requestId, runId);
				if (unfinished && state.phase !== 'calling') this.finishFailedRequest(state.requestId, status === 'stopped', error ?? '模型请求未完成', undefined, undefined, undefined, this.readWait(state)?.usage);
				if (unfinished && state.phase === 'calling') throw new Error('未能持久化模型调用的结果');
			}
			this.db.run('UPDATE runs SET status = ?, error = ?, stop_reason = ?, waited_ms = ?, ended_at = ? WHERE run_id = ?',
				status, error, run.stopCode ?? localFailure ?? (status === 'failed' ? 'failed' : null), waited, this.now(), runId);
			if (kind === 'response') {
				this.db.run('UPDATE member_states SET legacy_wake_boundary = NULL WHERE member_id = ?', memberId);
				if (status === 'completed') this.timeline.wakeRecoveredTasks(memberId);
			}
			this.db.run('DELETE FROM run_continuations WHERE run_id = ?', runId);
			const idle = this.idleStates.get(memberId);
			if (idle?.chance) this.saveIdle(memberId, { ...idle, idleSince: this.now() });
			else if (run.fromIdle && idle?.outcome?.kind === 'compacted') {
				this.saveIdle(memberId, { ...idle, outcome: { ...idle.outcome, status, error } });
				this.events.emit({ type: 'idleCompaction.changed', memberId });
			}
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
			const existing = this.continuation(runId);
			if (!existing || existing.memberId !== memberId || !this.validCheckpoint('response', existing, this.lastCheckpoint(runId))) throw new RecoveryProofError();
			let seenThroughItemId = existing.through;
			let requestId = existing.requestId;
			let first: IResponseInput | undefined;
			if (existing.phase === 'prepare' || existing.phase === 'optimization_prepare' || existing.phase === 'tools' || this.isOptimizationPhase(existing)) {
				if (existing.phase === 'tools') {
					seenThroughItemId = this.timeline.latestItemId(memberId);
					this.requestTransaction(() => {
						this.setPhase(runId, 'prepare', null, seenThroughItemId);
						this.claimWake(memberId, seenThroughItemId);
						this.db.run('UPDATE runs SET input_through_item_id = ? WHERE run_id = ?', seenThroughItemId, runId);
					});
				}
				first = await this.optimizeRounds(runId, memberId, signal, 'before_request', seenThroughItemId);
				if (!first) throw new RecoveryProofError();
				signal.throwIfAborted();
				requestId = this.insertRequest(runId, 'response', first.model, seenThroughItemId, first.measured.raw);
			}
			if (requestId === null) throw new Error('缺少回复请求记录');
			const id = requestId;
			const images = { count: 0, base64Bytes: 0 };
			this.changeActivity(memberId, { phase: 'model', calls: [] });
			let includedItems: number[] = [];
			const response = await this.request(memberId, runId, id, 'response', signal, async () => {
				const { member, model, built, prefix, tools, measured, input, images: stats } = first
					?? await this.responseInput(memberId, seenThroughItemId, signal, this.continuation(runId)?.phase === 'waiting');
				first = undefined;
				const { raw: estimated, budget } = measured;
				includedItems = built.units.flatMap(unit => unit.itemIds).filter(itemId => itemId > seenThroughItemId);
				images.count = stats.count;
				images.base64Bytes = stats.base64Bytes;
				const base = this.requestBase(member, model);
				const proof = this.optimizer.estimates;
				proof.start(member, proof.scope(memberId, model, base.reasoningEffort), prefix, tools, built.units, estimated, measured.reason);
				return { model, estimated, predicted: measured.tokens, budget, basis: measured.basis, reason: measured.reason, request: { ...base, input, tools } };
			}, images)
				.catch(error => {
					this.optimizer.estimates.cancel(memberId);
					throw error;
				});
			const itemIds = this.requestTransaction(() => {
				this.completeRequest(requestId, response);
				this.optimizer.estimates.complete(this.members.get(memberId)!, requestId, response);
				this.db.afterCommit(() => this.hotUsage.delete(memberId));
				this.timeline.markRequested(memberId, requestId, seenThroughItemId, includedItems);
				// 没有实际产出的一轮也记下，给使用者看，记成没带回，组装上下文时不读。什么都没返回时记一条空文字，网页端才显示得出「空回复」。
				const ids = this.timeline.appendModelOutputs(memberId, requestId, response.output.length > 0 ? response.output : [EMPTY_REPLY]);
				this.timeline.markSeen(memberId, seenThroughItemId);
				this.setPhase(runId, response.output.some(output => output.type === 'function_call') ? 'tools' : 'completed', requestId, seenThroughItemId, null);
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
					const { notices, ...result } = await this.executor.call({
						memberId, runId, callId, itemId: callItems.get(call)!, name, rawArguments, signal, waitingApproval: tracked.wait, runAllowed,
						waitingSandbox: (signal, index) => this.waitingSandbox(memberId, runId, callId, signal, index),
					}).finally(tracked.end);
					this.db.transaction(() => {
						this.timeline.appendToolResult(memberId, requestId, { callId, name, ...result });
						const run = this.active.get(memberId)!;
						this.db.run('UPDATE runs SET waited_ms = ? WHERE run_id = ?', run.waitedMs + approvalWaits.waitedMs(), runId);
						// 工具结果之后单独注入系统提示；notices 只是内部元数据，不写进工具结果。
						for (const text of notices ?? []) this.timeline.appendChangeNotice(memberId, systemNotice(text));
					});
					this.removeActivityCall(memberId, callId);
				});
			} finally {
				// 无论正常、报错还是被中止，都让这一轮的调用和结果一一对应。
				// 正常接着往下跑时不需要 wake；只有这次运行被中止、下次启动要接着处理时才放。
				this.timeline.ensureToolResults(memberId, requestId);
				if (signal.aborted && !this.active.get(memberId)?.shuttingDown) this.timeline.wakeToolRoundIfComplete(memberId, requestId);
			}
			signal.throwIfAborted();
		}
	}

	/**
	 * 没看过的内容超过上下文长度的四成五时，从最早的开始拿出上下文，直到不超过四成五：先拿不唤醒的，
	 * 会唤醒的本身就超过时也从最早的拿。最新的一条会唤醒的内容总是留着，只要它加上固定内容放得下。
	 * 拿掉的原文还在，在第一条被拿掉的位置放一条说明。
	 */
	private omitOverflow(member: IMember, contextWindow: number, through?: number): void {
		const memberId = member.memberId;
		const limit = contextWindow * OMIT_RATIO;
		// 发送前复核未读中的图片，不能用旧的缺图/占位尺寸放行。
		if (this.backlogs.get(memberId)?.images) this.backlogs.delete(memberId);
		if (this.unseenTokens(memberId) <= limit) return;
		const unseen: { item: TimelineItem; tokens: number }[] = [];
		for (let afterItemId = this.seenThrough(memberId); ;) {
			const items = this.timeline.list(memberId, { afterItemId, limit: 500 });
			if (items.length === 0) break;
			for (const item of items) {
				if (through !== undefined && item.itemId > through) break;
				const tokens = this.context.incomingTokens(memberId, item);
				// 变动说明和计划说明不拿：它们很短，拿掉了成员就不知道有变动、还有哪些事没做。
				if (tokens > 0 && item.kind !== 'change_notice' && item.kind !== 'plan') unseen.push({ item, tokens });
			}
			afterItemId = items.at(-1)!.itemId;
			if (through !== undefined && afterItemId >= through) break;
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
		this.wakeBacklogs.delete(memberId);
	}

	/** 只在决定要发出时才读全图。此后发送、预算和校准证明都使用这一份快照。 */
	private responseSnapshot(member: IMember, model: IResolvedModel, built: IBuiltContext, prefix: readonly object[], tools: IModelRequest['tools'],
		measured: IMeasuredUsage, requireImages = false): IResponseInput {
		const images: IImageStats = { count: 0, base64Bytes: 0 };
		const logical = this.context.input(prefix, built);
		const input = built.units.some(unit => unit.tokens.images)
			? this.resources.materialize(logical, model.entry.vision, images, requireImages, built.metadata) : logical;
		if (images.changed) {
			const units = this.context.withImages(built.units, model.entry.vision, built.metadata, images.changed);
			built = { ...built, units };
			measured = this.optimizer.measured(member, prefix, units, tools);
		}
		return { member, model, built, prefix, tools, measured, input, images };
	}

	/** 每轮重建后再用相同的上下文和前缀判断、发请求。重建不重置连压上限。 */
	private async optimizeRounds(
		runId: number, memberId: string, signal: AbortSignal, trigger: 'before_request' | 'after_run', through = this.continuation(runId)?.through,
	): Promise<IResponseInput | undefined> {
		const saved = this.continuation(runId);
		const rounds = (saved && this.readOptimization(saved)?.rounds) ?? { full: 0, stalled: 0 };
		let previousWindow: number | undefined;
		for (;;) {
			await this.snapshots.waitForSandbox();
			signal.throwIfAborted();
			this.memberFiles?.assertReady(memberId);
			const member = this.members.requireAi(memberId);
			const model = this.models.resolve(member.model);
			const max = windowOf(model);
			if (trigger === 'before_request' && previousWindow !== max && !this.isOptimizationPhase(this.continuation(runId))) this.omitOverflow(member, max, through);
			previousWindow = max;
			const snapshot = this.snapshots.prepare(member);
			let built = this.context.build(memberId, through, snapshot.memoryReplay);
			const prefix = this.context.prefix(member, snapshot);
			let measured = this.optimizer.measured(member, prefix, built.units, snapshot.tools);
			const resuming = this.isOptimizationPhase(this.continuation(runId));
			const needsCompaction = () => (measured.tokens >= max * OPTIMIZE_RATIO || trigger === 'before_request' && measured.budget > max)
				&& this.optimizer.canOptimize(memberId, max, built.units);
			if (!resuming && !needsCompaction()) {
				const room = trigger === 'before_request' ? this.responseSnapshot(member, model, built, prefix, snapshot.tools, measured) : undefined;
				if (room?.images.changed) ({ built, measured } = room);
				// 只有实际图片变动才有必要重新决定是否整理。已确定的输入直接交给发送流程。
				if (!room?.images.changed || !needsCompaction()) {
					if (measured.tokens > max) throw new ModelError('local_input_limit', `上下文过长（估算约 ${measured.tokens} token），没有可整理的旧内容，超过对话模型上限 ${max}`, false);
					if (room && (!Number.isSafeInteger(measured.budget) || measured.budget > max)) {
						throw new ModelError('local_input_limit', `上下文预计 ${measured.tokens} token，安全检查需要 ${measured.budget}，没有可整理的旧内容，超过对话模型上限 ${max}`, false);
					}
					return room;
				}
			}
			if (!resuming && this.compaction.until(memberId)) {
				if (trigger === 'before_request') {
					this.wakeBlockedTools(memberId);
					this.compaction.defer(memberId);
				}
				throw new ModelError('compaction_cooldown', '上下文整理冷却中，请等待冷却结束或手动整理上下文', false);
			}
			const result = await this.optimizeOnce(runId, member, model, { prefix, units: built.units, metadata: built.metadata, measured, snapshot }, signal, trigger, rounds,
				trigger === 'before_request' ? built.seenThroughItemId : undefined);
			if (result.stopReason) {
				throw new ModelError('compaction_stalled', result.stopReason, false);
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
		const { units, metadata } = this.context.build(memberId, this.continuation(runId)?.through, snapshot.memoryReplay);
		if (!this.isOptimizationPhase(this.continuation(runId)) && !this.optimizer.canOptimize(memberId, windowOf(model), units)) return;
		await this.optimizeOnce(runId, member, model, { prefix, units, metadata, measured: this.optimizer.measured(member, prefix, units, snapshot.tools), snapshot }, signal, 'manual');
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
		const { units, metadata } = this.context.build(memberId, this.continuation(runId)?.through, snapshot.memoryReplay);
		// 判断之后到开始之前成员又收到了内容，能处理的没有了：这次机会作废。
		if (!this.isOptimizationPhase(this.continuation(runId)) && !this.optimizer.canOptimize(memberId, windowOf(model), units)) {
			const state = this.idleStates.get(memberId);
			if (state) {
				this.saveIdle(memberId, { ...state, outcome: { kind: 'skipped', reason: 'nothing' } });
				this.events.emit({ type: 'idleCompaction.changed', memberId });
			}
			return;
		}
		await this.optimizeOnce(runId, member, model, { prefix, units, metadata, measured: this.optimizer.measured(member, prefix, units, snapshot.tools), snapshot }, signal, 'idle');
	}

	private readOptimization(state: IRunContinuation): IOptimizationProgress | undefined {
		if (!state.progress) return undefined;
		try {
			const value: unknown = JSON.parse(this.secrets.decrypt(state.progress) ?? 'null');
			if (!isRecord(value) || !isRecord(value.rounds) || ![value.rounds.full, value.rounds.stalled].every(count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)) return undefined;
			if (Object.keys(value).length === 1) return value as unknown as IOptimizationProgress;
			// 旧进度中的格式选择已失效。保留已提交的步骤和历史降级请求，续发时只用提示词约束输出。
			delete value.objectOnly;
			delete value.omitFormatFor;
			if (!Array.isArray(value.groups) || !value.groups.length || !value.groups.every(group => Array.isArray(group) && group.length === 2
				&& Number.isSafeInteger(group[0]) && Array.isArray(group[1]) && group[1].length && group[1].every(Number.isSafeInteger))
				|| !Array.isArray(value.carriedNumbers) || !value.carriedNumbers.every(Number.isSafeInteger) || !Array.isArray(value.requests)
				|| typeof value.memoryBefore !== 'string' || typeof value.partial !== 'boolean'
				|| value.proposalNumber !== 1 && value.proposalNumber !== 2
				|| value.requests.some(request => !isRecord(request) || !Number.isSafeInteger(request.requestId))
				|| value.proposalNumber === 2 && (!isRecord(value.requests[0]) || !['full', 'feedback_only', 'context_only'].includes(String(value.requests[0].retryMode))
					|| !isRecord(value.first) || !Number.isSafeInteger(value.first.requestId) || !Number.isFinite(value.first.estimated)
					|| !isRecord(value.first.response) || !Array.isArray(value.first.response.output) || !validOptimizationAttempt(value.first.sent))
				|| value.returned !== undefined && (!isRecord(value.returned) || !Array.isArray(value.returned.output) || !validOptimizationAttempt(value.sent))) return undefined;
			return value as unknown as IOptimizationProgress;
		} catch { return undefined; }
	}

	private saveOptimization(runId: number, progress: IOptimizationProgress): void {
		this.db.run('UPDATE run_continuations SET progress = ? WHERE run_id = ?', this.secrets.encrypt(JSON.stringify(progress)), runId);
	}

	/** 方案与重问进度随请求阶段保存。重建时只读取原范围，按现有规则重新准备。 */
	private async chooseProposal(
		runId: number, member: IMember, initialTarget: ICompactionTarget | undefined, built: IOptimizationRequest,
		conversation: IResolvedModel, context: IOptimizationContext, signal: AbortSignal, initial: IOptimizationProgress, rebuild: boolean,
		onAttempt: (sent: IOptimizationAttempt) => void,
	): Promise<{ proposal: ICheckedProposal; requestId: number; inputEstimate: number; fallbackReason?: string; sent: IOptimizationAttempt }> {
		const memberId = member.memberId;
		const requests = initial.requests;
		let progress = initial;
		let target = initialTarget;
		let packet = built;
		let currentConversation = conversation;
		let retryInput: ReturnType<Optimizer['retryInput']>;
		let packetMemory = context.snapshot.knownMemory;
		let owner = member;
		let tools = context.snapshot.tools;
		let sent = initial.sent ?? (target && optimizationAttempt(target, conversation, built));
		let refresh = rebuild && !initial.returned;
		const refreshPacket = (refreshModel: boolean) => {
			owner = this.members.requireAi(memberId);
			if (refreshModel) currentConversation = this.models.resolve(owner.model);
			if (refreshModel || !target) target = this.models.resolveCompaction(owner.compactionModel, currentConversation, this.effectiveReasoning(owner, currentConversation.defaultReasoning));
			const snapshot = this.snapshots.prepare(owner, undefined, refreshModel);
			packetMemory = snapshot.knownMemory;
			const { units, metadata } = this.context.build(memberId, this.continuation(runId)!.through, snapshot.memoryReplay);
			const prefix = this.context.prefix(owner, snapshot);
			context = { prefix, units, metadata, measured: this.optimizer.measured(owner, prefix, units, snapshot.tools), snapshot };
			packet = this.optimizationInput(owner, currentConversation, context, target, progress);
			retryInput = undefined;
			sent = optimizationAttempt(target, currentConversation, packet);
			tools = snapshot.tools;
			refresh = false;
			onAttempt(sent);
			// 本轮的范围和请求步骤已提交，重建只更新输入和估算。
		};
		let requestId = this.continuation(runId)!.requestId;
		const firstProposal = () => {
			const first = progress.first;
			return first && this.optimizer.check(memberId, { ...built, ...first.sent?.metrics }, first.response.output);
		};
		const backup = (reason: string) => {
			const proposal = firstProposal();
			const applied = progress.first?.sent;
			return proposal?.lowReduction && progress.first && applied
				? { proposal, requestId: progress.first.requestId, inputEstimate: progress.first.estimated, fallbackReason: reason, sent: applied }
				: undefined;
		};
		const buildRetry = (base: IOptimizationRequest) => {
			const first = progress.first;
			if (!first) throw new Error('缺少首份整理方案');
			const proposal = firstProposal()!;
			const low = proposal.lowReduction;
			const reason = low && compactionPrompt.lowReduction(low.freedPercent, low.afterPercent);
			const initialMode = requests[0]?.retryMode;
			if (!initialMode) throw new RecoveryProofError();
			const mode = packetMemory !== progress.memoryBefore && initialMode === 'full' ? 'feedback_only' : initialMode;
			const crossModel = !sent || !sameModel(first.sent.target, sent.target);
			const reported = first.sent.inputProof && first.sent.inputProof === sent?.inputProof ? first.response.usage?.inputTokens : undefined;
			return this.optimizer.retryInput(base, first.response.output, proposal, reason, reported, mode, crossModel, first.response.usage);
		};
		for (;;) {
			signal.throwIfAborted();
			const attempt = progress.proposalNumber;
			const index = attempt - 1;
			this.changeActivity(memberId, { phase: 'optimizing', calls: [], optimizationRequest: attempt, optimizationRequests: requests.slice(0, index) });
			let id = requestId;
			let response = progress.returned;
			if (!response) {
				const existing = requests[index];
				// 旧版本可能在格式降级后、续发同一份方案前停下。关联的失败请求仍计入诊断。
				const fallbackIds = existing?.formatFallbackRequestIds ?? [];
				// 同一份首问和反馈只拼一次。重建后按检查点重新回放，不能省略 full 的首份输出。
				const prepareInput = () => attempt === 1 ? { input: packet.input, extra: 0 } : retryInput ??= buildRetry(packet);
				const images: IImageStats = { count: 0, base64Bytes: 0 };
				const state = this.continuation(runId)!;
				if (id === null) {
					if (refresh || !target || this.optimizer.memoryChanged(memberId, packetMemory)) refreshPacket(refresh || !target);
					const prepared = prepareInput();
					if (!prepared) throw new ModelError('optimization', '重问会超出压缩模型上下文窗口，无法重新请求整理方案', false);
					id = this.requestTransaction(() => {
						const next = this.insertRequest(runId, 'optimization', target!.model, state.through, packet.firstEstimate + prepared.extra);
						requests[index] = { requestId: next, status: 'running', reasoning: '', output: null, problems: [], retries: existing?.retries ?? [], formatFallbackRequestIds: fallbackIds,
							...(existing?.formatFallbackUsage && { formatFallbackUsage: existing.formatFallbackUsage }), inputTokens: null, cachedTokens: null, outputTokens: null };
						this.saveOptimization(runId, progress);
						return next;
					});
				}
				requestId = id;
				const activeId = id;
				refresh ||= state.phase === 'waiting';
				let rebuildInputs = refresh;
				try {
					response = await this.request(memberId, runId, id, 'optimization', signal, async () => {
						await this.snapshots.waitForSandbox();
						signal.throwIfAborted();
						this.memberFiles?.assertReady(memberId);
						const rebuilding = rebuildInputs || !target || this.optimizer.memoryChanged(memberId, packetMemory);
						if (rebuilding) refreshPacket(rebuildInputs || !target);
						rebuildInputs = true;
						const actual = target!;
						if (packet.overBudget) throw new ModelError('compaction_budget', '当前配置无法装入已安排的整理范围', false);
						const prepared = prepareInput();
						if (!prepared) throw new ModelError('optimization', '当前配置下无法装入已安排的整理重问', false);
						images.count = images.base64Bytes = 0;
						images.changed = undefined;
						const vision = actual.model.entry.vision;
						const input = packet.images ? this.resources.materialize(prepared.input, vision, images, rebuilding || rebuild, context.metadata) : prepared.input;
						let { extra } = prepared;
						if (images.changed) {
							// 已领取的范围不变。按已读元数据修正预算、首问证明和末尾指令，禁止再取图片。
							const { prefix, metadata } = context;
							const units = this.context.withImages(context.units, currentConversation.entry.vision, metadata, images.changed);
							context = { ...context, units, measured: this.optimizer.measured(owner, prefix, units, tools) };
							packet = this.optimizationInput(owner, currentConversation, context, actual, progress);
							sent = optimizationAttempt(actual, currentConversation, packet);
							retryInput = undefined;
							const revised = prepareInput();
							if (packet.overBudget || !revised) throw new ModelError('compaction_budget', '图片变化后无法装入已安排的整理范围', false);
							extra = revised.extra;
							const task = packet.input.length - 1;
							input.length = task;
							for (let i = task; i < revised.input.length; i++) input.push(revised.input[i]!);
						}
						onAttempt(sent!);
						const report = progress.first?.sent.inputProof && progress.first.sent.inputProof === sent?.inputProof ? progress.first.response.usage?.inputTokens : undefined;
						const real = report && Number.isSafeInteger(report) && report > 0 ? report : 0;
						const predicted = (real || packet.predicted) + extra;
						const budget = Math.max(real, packet.compactionWindow - packet.retryBudget) + Math.ceil(extra * Math.max(packet.compactionScale, real / packet.firstEstimate));
						if (!Number.isSafeInteger(budget) || budget > packet.compactionWindow || !Number.isSafeInteger(predicted)) {
							throw new ModelError('compaction_budget', '整理请求超过当前模型的装载预算', false);
						}
						return { model: actual.model, estimated: packet.firstEstimate + extra, predicted, budget, partial: packet.partialTokens !== undefined, basis: real ? 'anchor' : packet.basis, reason: real ? 'first_question' : packet.reason, request: { ...this.requestBase(owner, actual.model), reasoningEffort: actual.reasoningEffort,
							input, tools,
						} };
					}, images);
				} catch (error) {
					if (signal.aborted || error instanceof RunWriteError || error instanceof RecoveryProofError) throw error;
					const usage = error instanceof ModelError ? error.usage : undefined;
					const automaticRetries = [...fallbackIds, id].reduce((count, request) => count + this.requestRetryCount(request), 0);
					requests[index] = { ...requests[index]!, status: 'failed', reasoning: '', error: errorText(error), automaticRetries,
						inputTokens: usage?.inputTokens ?? null, cachedTokens: usage?.cachedTokens ?? null, outputTokens: usage?.outputTokens ?? null, reasoningTokens: reportedTokens(usage?.reasoningTokens) ?? null };
					const fallback = error instanceof ModelError && backup('第二次请求出错，已采用第一次方案');
					if (fallback) return fallback;
					throw error;
				}
				const returned = { output: response.output, usage: response.usage, cacheDiagnostic: response.cacheDiagnostic };
				const covered = { ...progress, returned, sent };
				this.requestTransaction(() => {
					this.completeRequest(activeId, response!);
					this.setPhase(runId, 'optimization_returned', activeId, state.through);
					this.saveOptimization(runId, covered);
				});
				progress = covered;
			}
			if (id === null || !sent) throw new RecoveryProofError();
			onAttempt(sent);
			const facts = this.db.get<{ estimate: number; predicted: number | null; budget: number | null; window: number; provider: string; model: string; duration: number | null }>(`
				SELECT estimated_input_tokens AS estimate, predicted_input_tokens AS predicted, input_budget_tokens AS budget,
				context_window AS window, provider, model, output_duration_ms AS duration FROM model_requests WHERE request_id = ?`, id)!;
			const estimate = facts.estimate ?? sent.metrics.firstEstimate;
			const proposal = this.optimizer.check(memberId, { ...built, ...sent.metrics }, response.output, {
				attempt, allowMemory: requests[0]?.retryMode !== 'context_only',
			});
			const low = proposal.lowReduction;
			const retryReason = attempt === 1 && low ? compactionPrompt.lowReduction(low.freedPercent, low.afterPercent) : undefined;
			const existing = requests[index]!;
			requests[index] = { ...existing,
				...(facts.duration !== null && { outputDurationMs: facts.duration }),
				...(facts.predicted !== null && { predictedInputTokens: facts.predicted, inputBudgetTokens: facts.budget,
					target: { provider: facts.provider, model: facts.model, window: facts.window } }),
				status: 'completed', error: undefined, requestId: id, reasoning: reasoningText(response.output), output: outputText(response.output), problems: proposal.problems,
				automaticRetries: [...existing.formatFallbackRequestIds ?? [], id].reduce((count, request) => count + this.requestRetryCount(request), 0),
				inputTokens: response.usage?.inputTokens ?? null, cachedTokens: response.usage?.cachedTokens ?? null, outputTokens: response.usage?.outputTokens ?? null,
				...(reportedTokens(response.usage?.reasoningTokens) !== undefined && { reasoningTokens: response.usage!.reasoningTokens }),
				...cacheUsage(response.usage?.inputTokens, response.usage?.cachedTokens, response.usage?.cacheWriteTokens,
					response.usage?.cacheWrite30mTokens, response.usage?.cacheWrite12hTokens),
				...(response.cacheDiagnostic && { cacheDiagnostic: response.cacheDiagnostic }),
				...(proposal.numberCorrections && { numberCorrections: proposal.numberCorrections }),
				...(retryReason ? { retryReason } : {}), ...(proposal.problemCount ? { problemCount: proposal.problemCount } : {}), ...(proposal.memorySkipped ? { memorySkipped: true } : {}),
			};
			if (attempt === 1 && (proposal.contextInvalid || low)) {
				const previous = sent;
				if (!target || this.optimizer.memoryChanged(memberId, packetMemory)) refreshPacket(!target);
				const crossModel = !sameModel(previous.target, sent!.target);
				const retryMode = packetMemory !== progress.memoryBefore && !proposal.memoryOnly ? 'feedback_only' : undefined;
				const retry = this.optimizer.retryInput(packet, response.output, proposal, retryReason, previous.inputProof && previous.inputProof === sent?.inputProof ? response.usage?.inputTokens : undefined, retryMode, crossModel, response.usage);
				if (!retry) {
					if (low) return { proposal, requestId: id, inputEstimate: estimate, fallbackReason: '重问会超出压缩模型窗口，已采用第一次方案', sent: previous };
					throw new ModelError('optimization', '重问会超出压缩模型上下文窗口，无法重新请求整理方案', false);
				}
				retryInput = retry;
				requests[index] = { ...requests[index]!, retryMode: retry.mode };
				progress = { ...progress, proposalNumber: 2, first: { requestId: id, response: { output: response.output, usage: response.usage }, estimated: estimate, sent: previous },
					returned: undefined, sent: undefined };
				const state = this.continuation(runId)!;
				this.requestTransaction(() => {
					this.setPhase(runId, 'optimization_prepare', null, state.through);
					this.saveOptimization(runId, progress);
				});
				requestId = null;
				this.publishRunStats(memberId, runId);
				continue;
			}
			if (proposal.contextInvalid || !proposal.context.length) {
				const fallback = backup('第二次方案不合规，已采用第一次方案');
				if (fallback) return fallback;
			}
			if (!proposal.context.length) {
				const reason = requests[0]?.retryMode === 'context_only' && proposal.memoryOnly
					? '两次方案均只有长期记忆修改，缺少可用的摘要或删除操作。上下文和长期记忆均未修改。'
					: proposal.problems.slice(0, 3).join('；');
				throw new ModelError('optimization', reason, false);
			}
			return { proposal, requestId: id, inputEstimate: estimate, sent };
		}
	}

	private optimizationInput(member: IMember, conversation: IResolvedModel, context: IOptimizationContext,
		target: ICompactionTarget | undefined, progress?: IOptimizationProgress): IOptimizationRequest {
		const built = this.optimizer.request(member, context.prefix, windowOf(conversation), context.units, context.measured, target && {
			scope: this.optimizer.estimates.scope(member.memberId, target.model, target.reasoningEffort),
			ref: modelRef(target.model), window: windowOf(target.model), crossModel: !sameModel(modelRef(target.model), modelRef(conversation)), dedicated: target.source !== 'conversation',
			differentScope: !sameModel(modelRef(target.model), modelRef(conversation)) || target.reasoningEffort !== this.effectiveReasoning(member, conversation.defaultReasoning),
			imageInput: input => this.resources.describe(input, target.model.entry.vision, true, context.metadata),
		}, context.snapshot, progress && { groups: new Set(progress.groups.map(([number]) => number)), carried: new Set(progress.carriedNumbers), partial: progress.partial });
		if (!built) throw new ModelError('context', '没有可整理的旧内容', false);
		if (progress && !progress.groups.every(([number, ids]) => {
			const actual = built.groups.get(number)?.flatMap(unit => unit.itemIds);
			return actual?.length === ids.length && ids.every((id, index) => actual[index] === id);
		})) throw new ModelError('optimization', '原整理内容已变更，请重新整理', false);
		return { ...built, memoryBefore: progress?.memoryBefore ?? built.memoryBefore };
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
		context: IOptimizationContext, signal: AbortSignal, trigger: IOptimization['trigger'],
		roundBudget?: IRounds, through?: number,
	): Promise<IOptimization> {
		const memberId = member.memberId;
		const state = this.continuation(runId);
		const active = this.active.get(memberId);
		if (!state || !active || state.memberId !== memberId || !this.validCheckpoint(active.kind, state, this.lastCheckpoint(runId))) throw new RecoveryProofError();
		const stored = this.readOptimization(state);
		const prior = stored?.groups ? stored : undefined;
		const startedAt = prior?.startedAt ?? this.now();
		const rounds = roundBudget ?? prior?.rounds ?? { full: 0, stalled: 0 };
		const max = windowOf(conversation);
		const initial = context.measured;
		let before = initial.raw;
		const beforeUsage = prior ? prior.beforeUsage : { ...modelRef(conversation), window: max, estimatedTokens: initial.tokens, basis: initial.basis, budgetTokens: initial.budget };
		let version: number | undefined = ESTIMATE_VERSION;
		let compactionModel: IOptimization['compactionModel'];
		let partialTokens: number | undefined;
		let budget: IOptimization['compactionOverflow'];
		const requests = prior?.requests ?? [];
		const record = (status: IOptimization['status'], error: string | null): IOptimization => ({
			runId, trigger, status, error, startedAt, endedAt: this.now(), estimate: { before, after: null }, requests,
			estimateVersion: version, contextUsage: beforeUsage && { before: beforeUsage, after: null },
			...(compactionModel ? { compactionModel } : {}),
			...(partialTokens !== undefined ? { partialTokens } : {}),
		});
		let saved: { itemId: number; final: IOptimization & { schedule: NonNullable<IOptimization['schedule']> } };
		try {
			// 确认有可整理内容以后才取设置。
			const target = prior?.returned && prior.sent ? undefined
				: this.models.resolveCompaction(member.compactionModel, conversation, this.effectiveReasoning(member, conversation.defaultReasoning));
			compactionModel = prior?.returned ? prior.sent?.target : target && compactionRef(target);
			const built = this.optimizationInput(member, conversation, context, target, prior);
			const progress: IOptimizationProgress = prior ?? {
				startedAt, trigger, beforeUsage, rounds, groups: [...built.groups].map(([number, units]) => [number, units.flatMap(unit => unit.itemIds)]),
				carriedNumbers: built.carriedNumbers, partial: built.chunkTokens !== undefined,
				memoryBefore: built.memoryBefore, requests, proposalNumber: 1,
			};
			const noteAttempt = ({ target, metrics, version: sentVersion }: IOptimizationAttempt) => {
				version = sentVersion;
				compactionModel = target;
				partialTokens = metrics.partialTokens;
				before = metrics.before;
				budget = { window: metrics.compactionWindow, firstEstimate: metrics.firstEstimate };
			};
			if (target) noteAttempt(optimizationAttempt(target, conversation, built));
			if (built.overBudget && !prior) throw new ModelError('compaction_budget', `最早一组内容和整理说明超出整理预算（压缩模型上限 ${built.compactionWindow} 的 80%），请更换窗口更大的压缩模型`, false);
			const { proposal, requestId, inputEstimate, fallbackReason, sent } = await this.chooseProposal(runId, member, target, built, conversation, context, signal, progress, !!prior, noteAttempt);
			noteAttempt(sent);
			this.publishOptimizationRequests(memberId, requests.slice());
			signal.throwIfAborted();
			const verified = await this.optimizer.verifyKeywords(memberId, built, proposal, signal);
			signal.throwIfAborted();
			this.memberFiles?.assertReady(memberId);
			const next = this.members.requireAi(memberId);
			const currentModel = this.models.resolve(next.model);
			const currentRef = modelRef(currentModel);
			const currentWindow = windowOf(currentModel);
			const sameConversation = sameModel(sent.conversation, currentRef);
			const separate = sent.metrics.separateCalibration || !sameConversation;
			const beforeUnits = this.context.units(memberId);
			const reuse = this.reuseBasis(memberId, beforeUnits, currentModel, sameConversation && sameModel(sent.target, currentRef) ? sent.metrics.sharedUnits : 0);
			let shared = 0;
			while (shared < reuse.shared && sameUnit(beforeUnits[shared], context.units[shared])) shared++;
			const sentUnits = Math.max(reuse.sent, shared);
			const sentRequestId = shared > reuse.sent || (!reuse.comparable && shared > 0) ? requestId : reuse.requestId;
			saved = this.requestTransaction(() => {
				const appliedRequest = requests.find(request => request.requestId === requestId)!;
				const result: IOptimization = {
					...record('completed', null),
					compactionRatio: calibrationRatio(appliedRequest.inputTokens, inputEstimate),
					...(requests.length > 1 || requests[0]?.retryReason ? { appliedRequestId: requestId } : {}),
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
				const retained = this.context.build(memberId, state.through).units;
				let kept = 0;
				let tokens = 0;
				while (kept < sentUnits && sameUnit(beforeUnits[kept], retained[kept])) {
					const unit = beforeUnits[kept++]!;
					tokens += unit.tokens.other + unit.tokens.thinking;
				}
				const reliable = reuse.comparable || shared > 0;
				const boundary = reliable && sentRequestId !== undefined ? { responseRequestId: reuse.responseRequestId, requestId: sentRequestId, units: kept } : undefined;
				const snapshot = this.snapshots.prepare(next, { reusableTokens: reliable ? tokens : undefined });
				const prefix = this.context.prefix(next, snapshot);
				// prepare 可能恢复说明或追加计划。后值必须包含同一范围内最终会发送的条目。
				const afterUnits = this.context.build(memberId, state.through, snapshot.memoryReplay).units;
				this.optimizer.estimates.retain(next, prefix, snapshot.tools, context.units, afterUnits);
				const measured = this.optimizer.measured(next, prefix, afterUnits, snapshot.tools);
				const { raw: after, budget: budgetTokens } = measured;
				const input = measured.tokens;
				const contextUsage = beforeUsage && { before: beforeUsage, after: { ...currentRef, window: currentWindow, estimatedTokens: input, basis: measured.basis, budgetTokens } };
				const conversationCalibration = separate ? { ...currentRef, throughItemId: state.through, tokens: input } : undefined;
				const high = input >= currentWindow * OPTIMIZE_RATIO;
				const blocked = trigger === 'before_request' && budgetTokens > currentWindow;
				const needsMore = input > currentWindow || blocked || (high && this.optimizer.canOptimize(memberId, currentWindow, afterUnits));
				// 迁移前检查点或中途换模不能把不同范围的差额当作有效进展。
				const freed = sameConversation && sent.version === ESTIMATE_VERSION ? before - after : 0;
				const outcome = compactionProgress(rounds, sent.metrics.chunkTokens, freed, !!proposal.lowReduction, needsMore);
				const limit = blocked ? `安全检查需要 ${budgetTokens}，超过对话模型上限 ${currentWindow}` : input > currentWindow ? `超过对话模型上限 ${currentWindow}` : `未降至对话模型上限 ${currentWindow} 的 70% 以下`;
				const stopReason = outcome.reason ? `${outcome.reason}，上下文仍约 ${input} token，${limit}` : undefined;
				const endedAt = this.now();
				const schedule = this.compaction.next(memberId, { ...result, endedAt }, {
					...outcome, high, needsMore, freed, blockedThrough: stopReason ? through : undefined, blockedRunId: stopReason && through !== undefined ? runId : undefined,
				});
				if (stopReason && through) this.wakeBlockedTools(memberId);
				const final = { ...result, endedAt, schedule, stopReason, conversationCalibration, contextUsage, reuse: boundary, estimate: { before, after } };
				this.timeline.updateOptimization(memberId, itemId, final);
				const nextPhase = stopReason ? 'failed' : trigger === 'manual' || trigger === 'idle' || !needsMore && trigger === 'after_run' ? 'completed'
					: needsMore ? 'optimization_prepare' : 'prepare';
				this.setPhase(runId, nextPhase, null, state.through, nextPhase === 'optimization_prepare' ? this.secrets.encrypt(JSON.stringify({ rounds })) : null);
				if (stopReason) this.db.run('UPDATE runs SET error = ? WHERE run_id = ?', stopReason, runId);
				return { itemId, final };
			});
		} catch (error) {
			if (error instanceof RunWriteError || error instanceof RecoveryProofError || error instanceof PendingFileOperationError || this.active.get(memberId)?.shuttingDown) throw error;
			const stopped = signal.aborted;
			const reason = stopped ? this.active.get(memberId)?.stopReason ?? '已暂停' : errorText(error);
			const local = localRunFailure(error);
			const failed: IOptimization = {
				...record(stopped ? 'stopped' : 'failed', reason),
				...(!stopped && local && { issue: { code: local } }),
				...(!stopped && error instanceof ModelError && error.retryDecision?.reason === 'wait_too_long'
					&& { retryAfterAt: error.retryDecision.retryAfterAt ?? null }),
				...(!stopped && budget && error instanceof ModelError && error.inputTooLong ? { compactionOverflow: budget } : {}),
			};
			const schedule = stopped ? undefined : this.compaction.next(memberId, failed, {
				high: context.measured.tokens >= max * OPTIMIZE_RATIO, blockedThrough: through, blockedRunId: through === undefined ? undefined : runId,
			});
			const itemId = this.db.transaction(() => {
				if (through && !stopped) this.wakeBlockedTools(memberId);
				const id = this.timeline.appendOptimization(memberId, { ...failed, schedule });
				const previous = this.continuation(runId)!;
				if (previous.requestId !== null && (previous.phase === 'waiting' || previous.phase === 'request')) {
					this.finishFailedRequest(previous.requestId, stopped, reason, undefined, undefined, undefined, this.readWait(previous)?.usage);
				}
				this.setPhase(runId, 'failed', previous.requestId, state.through, null);
				this.db.run('UPDATE runs SET error = ? WHERE run_id = ?', through && !stopped ? `上下文整理失败：${reason}` : reason, runId);
				return id;
			});
			if (schedule && this.started && !this.members.get(memberId)?.deleted) this.compaction.set(memberId, itemId, schedule);
			if (through && !stopped) {
				throw new ModelError(local ?? 'optimization', `上下文整理失败：${reason}`, false);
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
		const snapshot = this.snapshots.current(member);
		const units = this.context.unitInfos(memberId, snapshot.memoryReplay);
		return this.optimizer.inputTokens(member, snapshot.prefix, units, snapshot.tools) >= max * OPTIMIZE_RATIO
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
		const seen = this.seenThrough(memberId);
		return this.timeline.forRequest(memberId, last.request_id).some(item => item.itemId > seen && item.contextState === 'visible'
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
			optimizationRequests: change.phase === 'optimizing' ? change.optimizationRequests?.map(presentOptimizationRequest) ?? current.optimizationRequests : [],
		});
	}

	/**
	 * 整理上下文时把已完成的请求推给网页端：进行中就能看到每次请求的思考、输出和不合规的地方，不用等整轮结束。
	 * 还是同一步，since 不变，网页端正在显示的流式思考才不会断。
	 */
	private publishOptimizationRequests(memberId: string, requests: readonly IOptimizationRequestRecord[]): void {
		const current = this.activities.get(memberId);
		if (current?.phase === 'optimizing') this.setActivity(memberId, { ...current, request: undefined, output: null, optimizationRequests: requests.map(presentOptimizationRequest) });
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

	/** 只有实际等待沙箱就绪的调用才到这里。脚本可同时等多条命令，一个就绪不能清掉其他命令的提示。 */
	private waitingSandbox(memberId: string, runId: number, callId: string, signal: AbortSignal, index?: number): () => void {
		let shown = false;
		const update = (waiting: boolean) => {
			const current = this.activities.get(memberId);
			if (current?.phase !== 'tools' || current.run.runId !== runId) return;
			const call = current.calls.find(item => item.callId === callId);
			if (!call) return; // 外层脚本已转后台或已经结束。
			const { sandboxInitializing, ...rest } = call;
			const nested = sandboxInitializing && sandboxInitializing !== true ? sandboxInitializing : [];
			const indexes = index === undefined ? [] : waiting ? [...nested, index] : nested.filter(i => i !== index);
			const next: IActivityCall = index === undefined && waiting ? { ...rest, sandboxInitializing: true }
				: indexes.length ? { ...rest, sandboxInitializing: indexes } : rest;
			this.setActivity(memberId, { ...current, calls: current.calls.map(item => item === call ? next : item) });
		};
		const timer = setTimeout(() => {
			if (signal.aborted) return;
			shown = true;
			update(true);
		}, SANDBOX_HINT_DELAY_MS);
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			if (!shown) return;
			shown = false;
			update(false);
		};
		signal.addEventListener('abort', done, { once: true });
		return done;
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
	private unseenTokens(memberId: string, seenThrough = this.seenThrough(memberId), scheduling = false): number {
		const caches = scheduling ? this.wakeBacklogs : this.backlogs;
		let backlog = caches.get(memberId);
		if (!backlog || backlog.seenThrough !== seenThrough) {
			backlog = { seenThrough, throughItemId: seenThrough, tokens: 0 };
			if (!this.db.inTransaction) caches.set(memberId, backlog);
		} else if (this.db.inTransaction) {
			backlog = { ...backlog };
		}
		for (;;) {
			const items = this.timeline.list(memberId, { afterItemId: backlog.throughItemId, limit: 500 });
			if (items.length === 0) return backlog.tokens;
			for (const item of items) {
				if (scheduling && (item.kind === 'change_notice' || item.kind === 'plan' || item.kind === 'tool_result'
					|| item.kind === 'task_result' && item.task.recoveredOnStartup)) continue;
				const size = this.context.incomingSize(memberId, item);
				backlog.tokens += size.tokens;
				backlog.images ||= size.images;
			}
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
			...serviceTierOption(member),
		};
	}

	/** 成员实际用的思考强度：成员自己设置的优先，没设置时用模型设置里的默认思考强度。 */
	private effectiveReasoning(member: IMember, defaultReasoning: string | undefined): string | null {
		return member.reasoningEffort ?? defaultReasoning ?? null;
	}

	private async responseInput(memberId: string, through: number, signal: AbortSignal, requireImages: boolean): Promise<IResponseInput> {
		await this.snapshots.waitForSandbox();
		signal.throwIfAborted();
		this.memberFiles?.assertReady(memberId);
		const member = this.members.requireAi(memberId);
		const model = this.models.resolve(member.model);
		const snapshot = this.snapshots.prepare(member, undefined, true);
		const built = this.context.build(memberId, through, snapshot.memoryReplay);
		const prefix = this.context.prefix(member, snapshot);
		const measured = this.optimizer.measured(member, prefix, built.units, snapshot.tools);
		const room = this.responseSnapshot(member, model, built, prefix, snapshot.tools, measured, requireImages);
		const { budget, tokens } = room.measured;
		if (!Number.isSafeInteger(budget) || budget > windowOf(model)) {
			throw new ModelError('local_input_limit', `当前输入预计 ${tokens} token，安全检查需要 ${budget}，超过对话模型上限 ${windowOf(model)}`, false);
		}
		return room;
	}

	private isOptimizationPhase(state: IRunContinuation | undefined): boolean {
		return !!state?.progress && state.phase !== 'completed' && state.phase !== 'failed' && !!this.readOptimization(state)?.groups;
	}

	private setPhase(runId: number, phase: IRunContinuation['phase'], requestId: number | null, through: number, progress?: string | null): void {
		const changed = this.db.run(`UPDATE run_continuations SET phase = ?, request_id = ?, through_item_id = ?, next_at = NULL, retry_json = NULL,
			progress = CASE WHEN ? = 1 THEN ? ELSE progress END WHERE run_id = ?
			AND (? IS NULL OR EXISTS (SELECT 1 FROM model_requests WHERE run_id = ? AND request_id = ?))`,
			phase, requestId, through, Number(progress !== undefined), progress ?? null, runId, requestId, runId, requestId).changes;
		if (changed !== 1) throw new Error('没有可更新的运行阶段');
	}

	private insertRequest(runId: number, kind: RunKind, model: IResolvedModel, seenThroughItemId: number, estimated: number, progress: string | null = null): number {
		return this.requestTransaction(() => {
			const id = this.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at,
				context_window, estimated_input_tokens, attempt_count) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, 0)`,
				runId, kind, model.provider.id, model.entry.model, seenThroughItemId, this.now(), windowOf(model), estimated).lastId;
			this.setPhase(runId, 'request', id, seenThroughItemId, progress);
			return id;
		});
	}

	private completeRequest(requestId: number, response: IModelResponse): void {
		const ended = this.now();
		this.db.transaction(() => {
			const duration = response.outputDurationMs;
			this.db.run(`UPDATE model_requests SET status = 'completed', ${USAGE_UPDATE}, ended_at = ?, response_service_tier = ?, output_duration_ms = ? WHERE request_id = ?`,
				...usageValues(response.usage), ended, response.serviceTier ?? null,
				duration !== undefined && Number.isSafeInteger(duration) && duration > 0 ? duration : null, requestId);
			// 只补齐已有的重试行。一次成功仍只更新主表，不保存比较用的响应 ID。
			const evidence = response.transport?.completedReceived ? JSON.stringify({ source: 'response.completed',
				requestId: response.providerRequestId, transport: safeTransport(response.transport) }) : null;
			this.finishAttempt(requestId, () => this.db.run(`UPDATE model_request_attempts SET status = 'completed', ended_at = ?, evidence_json = ?, response_service_tier = ?
				WHERE request_id = ? AND status = 'running'`, ended, evidence, response.serviceTier ?? null, requestId));
		});
	}

	private requestActivity(memberId: string, request: IRequestActivity | undefined, started = false): void {
		const current = this.activities.get(memberId);
		if (!current) return;
		const { run } = current;
		this.setActivity(memberId, { ...current, request, output: null, run: started ? this.runStats(run.runId, run.kind, run.startedAt) : run });
	}

	private lastCheckpoint(runId: number): IRequestCheckpoint | undefined {
		return this.db.get<IRequestCheckpoint>(`SELECT request_id AS id, status, attempt_count AS attempts,
			seen_through_item_id AS through, kind, attempt_started_at AS started, provider, model FROM model_requests WHERE run_id = ? ORDER BY request_id DESC LIMIT 1`, runId);
	}

	private async request(
		memberId: string, runId: number, requestId: number, kind: RunKind, signal: AbortSignal, prepare: () => Promise<IPreparedRequest> | IPreparedRequest,
		images: { count: number; base64Bytes: number },
	): Promise<IModelResponse> {
		for (;;) {
			const state = this.continuation(runId);
			const previous = this.lastCheckpoint(runId);
			const run = this.active.get(memberId);
			if (!run || run.runId !== runId || !state || state.memberId !== memberId || state.requestId !== requestId || previous?.kind !== kind
				|| previous.attempts === null || (state.phase !== 'request' && state.phase !== 'waiting') || !this.validCheckpoint(run.kind, state, previous)) throw new RecoveryProofError();
			const waiting = this.readWait(state);
			const attempts = previous.attempts;
			let prepared: Awaited<ReturnType<typeof prepare>>;
			try {
				if (waiting) {
					this.requestActivity(memberId, { requestId, attempt: attempts, retry: { at: waiting.decision.nextAt, maxRetries: waiting.decision.maxRetries, category: waiting.category } });
					await waitForRetry(waiting.decision.nextAt, signal, this.now);
				}
				signal.throwIfAborted();
				prepared = await prepare();
				signal.throwIfAborted();
			} catch (error) {
				if (!this.active.get(memberId)?.shuttingDown) {
					this.requestTransaction(() => {
						this.finishFailedRequest(requestId, signal.aborted, signal.aborted ? '模型请求已停止' : errorText(error),
							undefined, signal.aborted ? 'stopped' : 'preparation_failed', undefined, waiting?.usage);
						this.setPhase(runId, 'failed', requestId, state.through);
					});
				}
				throw signal.aborted ? error : new RequestPreparationError(error);
			}
			const started = this.now();
			if (waiting && waiting.decision.nextAt > started) continue;
			const { model, estimated } = prepared;
			const provider = model.provider.id;
			// 每次真正发送前读成员的最新开关；包括整理和自动重试，不改正在发送的尝试。
			const { serviceTier } = serviceTierOption(this.members.requireAi(memberId));
			const gradedRequest: IModelRequest = { ...prepared.request, serviceTier };
			const comparisonResponseId = kind === 'optimization' ? this.comparisons.comparison(memberId, provider, gradedRequest) : undefined;
			const request = comparisonResponseId ? { ...gradedRequest, comparisonResponseId } : gradedRequest;
			const requestedFastMode = Number(serviceTier === 'priority');
			const modelName = model.entry.model;
			const attempt = attempts + 1;
			const claimed = this.requestTransaction(() => {
				const current = this.continuation(runId);
				const available = this.db.get(`SELECT 1 FROM model_requests request JOIN runs run ON run.run_id = request.run_id
					JOIN members member ON member.member_id = run.member_id JOIN member_states state ON state.member_id = member.member_id
					WHERE request.request_id = ? AND request.run_id = ? AND request.kind = ? AND request.status = 'running'
					AND request.attempt_count = ? AND request.seen_through_item_id = ? AND request.attempt_started_at IS ? AND run.status = 'running' AND run.stop_reason IS NULL
					AND (state.paused = 0 OR run.start_reason = 'manual') AND member.deleted_at IS NULL`, requestId, runId, kind, attempts, state.through, previous.started);
				if (!available || !current || current.memberId !== memberId || current.requestId !== requestId || current.phase !== state.phase
					|| current.through !== state.through || current.nextAt !== state.nextAt || current.retryJson !== state.retryJson || current.progress !== state.progress
					|| current.nextAt !== null && current.nextAt > started) return false;
				this.setPhase(runId, 'calling', requestId, state.through);
				this.db.run(`UPDATE model_requests SET attempt_count = ?, attempt_started_at = ?, provider = ?, model = ?,
					context_window = ?, estimated_input_tokens = ?, image_count = ?, image_base64_bytes = ?, estimate_version = ?,
					predicted_input_tokens = ?, input_budget_tokens = ?, estimate_basis = ?, estimate_reason = ?, estimate_scope = ?, estimate_partial = ?, body_bytes = NULL,
					requested_fast_mode = ?, response_service_tier = NULL WHERE request_id = ?`,
					attempt, started, provider, modelName, windowOf(model), estimated, images.count, images.base64Bytes, ESTIMATE_VERSION,
					prepared.predicted, prepared.budget, prepared.basis, prepared.reason,
					kind === 'optimization' ? this.optimizer.estimates.scope(memberId, model, request.reasoningEffort) : null,
					Number(!!prepared.partial), requestedFastMode, requestId);
				if (attempt > 1) this.writeAttempt(requestId, () => this.db.run(`INSERT INTO model_request_attempts
					(request_id, attempt, started_at, status, provider, model, requested_fast_mode) VALUES (?, ?, ?, 'running', ?, ?, ?)`,
					requestId, attempt, started, provider, modelName, requestedFastMode));
				return true;
			});
			if (!claimed) throw new RecoveryProofError();
			this.requestActivity(memberId, { requestId, attempt }, true);
			let finishCapture: FinishCapture | undefined;
			let response: IModelResponse;
			try {
				// 每次尝试独立，从等待响应开始。只在输出类型或工具名变化时更新活动，不重置 since。
				let lastOutput: ModelOutputStart | undefined;
				const onOutput = (output: ModelOutputStart) => {
					if (lastOutput?.type === output.type && (output.type !== 'call' || lastOutput.type === 'call' && lastOutput.name === output.name)) return;
					const current = this.activities.get(memberId);
					if (current?.run.runId !== runId || current.request?.requestId !== requestId || current.request.attempt !== attempt
						|| current.request.retry || current.request.discard || signal.aborted) return;
					lastOutput = output;
					this.setActivity(memberId, { ...current, output, request: { ...current.request, streaming: true } });
				};
				response = await this.client.respond(request, signal, (type, delta) => {
					// 只提供增量的客户端同样可以报告思考或正文。整理方案 JSON 不作为正文发给前端。
					if (lastOutput?.type !== type && delta.trim()) onOutput({ type });
					if (kind === 'response' || type === 'reasoning') this.events.delta({ type: 'run.delta', memberId, runId, requestId, attempt, kind: type, delta });
				}, onOutput, (bytes, body) => {
					try { this.db.run('UPDATE model_requests SET body_bytes = ? WHERE request_id = ?', bytes, requestId); }
					catch { /* 诊断采集失败不影响模型调用。 */ }
					if (!finishCapture && body !== undefined && this.requestDebug?.enabled) {
						finishCapture = this.requestDebug.capture({
							memberId, runId, requestId, kind, attempt, provider, model: modelName, startedAt: started,
							comparisonRequestId: comparisonResponseId ? this.comparisons.localRequestId(memberId, comparisonResponseId) : undefined,
						}, body, bytes, request.connection.apiKey);
					}
				});
				signal.throwIfAborted();
			} catch (caught) {
				if (signal.aborted && this.active.get(memberId)?.shuttingDown) {
					finishCapture?.({ status: 'stopped', endedAt: this.now() });
					throw signal.reason;
				}
				const error = caught instanceof ModelError ? caught : new ModelError('unknown', '调用模型出错');
				const stopped = signal.aborted || error.code === 'stopped';
				const ended = this.now();
				const ordinary = decideRetry(error.evidence, attempt, stopped, ended, Math.random);
				// 可选参数被明确拒绝也走持久化重试路径，真实调用次数和中断恢复与普通请求一致。
				const fallback = !stopped && attempt <= MAX_AUTOMATIC_RETRIES && !error.evidence.retryAfter
					&& this.comparisons.rejectedParameter(provider, request, error);
				const evidence = diagnosticEvidence(error.evidence, request.connection.apiKey);
				finishCapture?.({ status: stopped ? 'stopped' : 'failed', endedAt: ended, usage: error.usage,
					httpStatus: evidence.httpStatus, transport: evidence.transport, ...(fallback && { comparisonRejected: true }) });
				const decision = fallback ? { reason: 'retry' as const, nextAt: ended, waitMs: 0, maxRetries: attempt } : ordinary;
				const category = stopped ? 'stopped' : error.category;
				const summary = failureSummary(error.evidence, category);
				const final = decision.nextAt === undefined;
				const detail = decision.reason === 'wait_too_long' ? `${summary}，已停止自动等待`
					: decision.reason === 'input_limit' || decision.reason === 'quota' ? `${summary}，已停止自动重发` : summary;
				this.requestTransaction(() => {
					const responseTier = error.responseServiceTier ?? null;
					this.db.run('UPDATE model_requests SET response_service_tier = ? WHERE request_id = ?', responseTier, requestId);
					this.finishAttempt(requestId, () => this.db.run(`INSERT INTO model_request_attempts (request_id, attempt, started_at, ended_at, status, provider, model, category, basis, evidence_json, decision_json, summary, requested_fast_mode, response_service_tier)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (request_id, attempt) DO UPDATE SET ended_at = excluded.ended_at,
						status = excluded.status, category = excluded.category, basis = excluded.basis, evidence_json = excluded.evidence_json,
						decision_json = excluded.decision_json, summary = excluded.summary, response_service_tier = excluded.response_service_tier`,
						requestId, attempt, started, ended, stopped ? 'stopped' : 'failed', provider, modelName, category, error.basis,
						JSON.stringify(evidence), JSON.stringify(decision), summary, requestedFastMode, responseTier));
					if (final) {
						this.finishFailedRequest(requestId, stopped, detail, category, decision.reason, decision.retryAfterAt, error.usage);
						this.setPhase(runId, 'failed', requestId, state.through);
						if (stopped && !signal.aborted) this.db.run("UPDATE runs SET stop_reason = 'sdk_stopped', error = ? WHERE run_id = ?", SDK_STOPPED, runId);
					} else {
						const wait = { attempt, decision: { ...decision, nextAt: decision.nextAt! }, category, usage: error.usage } satisfies IRetryWait;
						this.db.run(`UPDATE run_continuations SET phase = 'waiting', next_at = ?, retry_json = ? WHERE run_id = ?`, decision.nextAt!, JSON.stringify(wait), runId);
					}
				});
				this.log?.write(stopped ? 'model.request.stopped' : final ? 'model.request.failed' : 'model.request.retry', {
					memberId, runId, requestId, attempt, category, code: evidence.code, status: evidence.httpStatus, upstreamStatus: evidence.upstreamStatus,
					decision: decision.reason, waitMs: decision.waitMs, elapsedMs: ended - started, ...evidence.transport,
				});
				if (final) {
					this.requestActivity(memberId, { requestId, attempt, discard: true });
					if (stopped) {
						const active = this.active.get(memberId);
						if (active && !signal.aborted) {
							active.stopCode = 'sdk_stopped';
							this.abort(active, SDK_STOPPED);
						}
						throw signal.reason ?? error;
					}
					throw new ModelError(error.code, detail, error.evidence, error.usage, decision);
				}
				continue;
			}
			if (kind === 'response') this.comparisons.remember(memberId, provider, request, response, requestId);
			else if (!response.cacheDiagnostic) {
				if (comparisonResponseId) response = { ...response, cacheDiagnostic: { type: 'not_reported' } };
				else if (this.comparisons.unsupported(provider, request)) response = { ...response, cacheDiagnostic: { type: 'unsupported' } };
			}
			const transport = safeTransport(response.transport);
			finishCapture?.({ status: 'completed', endedAt: this.now(), usage: response.usage, cacheDiagnostic: response.cacheDiagnostic, transport });
			const info = response.diagnostics;
			if (transport?.recoveredAfterCompleted || info && ((!info.textLength && !info.calls) || info.refusals || (info.doneItems && info.finalItems !== null && info.doneItems !== info.finalItems))) {
				this.log?.write('model.response', { memberId, runId, requestId, attempt, ...info, ...response.usage, ...transport });
			}
			return response;
		}
	}

	private requestTransaction<T>(write: () => T): T {
		try { return this.db.transaction(write); }
		catch (error) { throw new RunWriteError(error); }
	}

	private readWait(state: IRunContinuation): IRetryWait | undefined {
		if (state.phase !== 'waiting' || !Number.isSafeInteger(state.nextAt) || !state.retryJson) return undefined;
		try {
			const wait = JSON.parse(state.retryJson) as IRetryWait;
			return wait.decision?.reason === 'retry' && wait.decision.nextAt === state.nextAt && typeof wait.category === 'string'
				&& Number.isSafeInteger(wait.decision.maxRetries) && wait.decision.maxRetries <= MAX_AUTOMATIC_RETRIES
				&& Number.isSafeInteger(wait.attempt) && wait.attempt >= 1 && wait.attempt <= wait.decision.maxRetries ? wait : undefined;
		} catch { return undefined; }
	}

	private requestRetryCount(requestId: number): number {
		return this.db.get<{ count: number }>('SELECT MAX(0, attempt_count - 1) AS count FROM model_requests WHERE request_id = ?', requestId)?.count ?? 0;
	}

	/** 可选明细约束失败时保留主记录。其他 SQLite 错误由主事务处理。 */
	private writeAttempt(requestId: number | undefined, write: () => void): boolean {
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
			${USAGE_UPDATE} WHERE request_id = ?`,
			stopped ? 'stopped' : 'failed', summary, this.now(), category, reason, retryAfterAt ?? null,
			...usageValues(usage), requestId);
	}
}

function waitForRetry(at: number, signal: AbortSignal, now: () => number): Promise<void> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const check = () => {
			const delay = at - now();
			if (delay > 0) timer = setTimeout(check, Math.min(delay, 60_000));
			else {
				signal.removeEventListener('abort', abort);
				resolve();
			}
		};
		signal.addEventListener('abort', abort, { once: true });
		check();
	});
}

function localRunFailure(error: unknown): LocalRunFailure | undefined {
	const cause = error instanceof RequestPreparationError ? error.cause : error;
	if (!(cause instanceof ModelError) || cause.evidence.source !== 'local') return undefined;
	return cause.code === 'config' ? 'model_unavailable' : readLocalRunFailure(cause.code);
}

/** 运行、压缩出错时记下的原因：模型的错误原样写，别的是运行时内部错误。 */
function errorText(error: unknown): string {
	return error instanceof ModelError || error instanceof RequestPreparationError ? error.message : `运行时内部错误：${errorMessage(error)}`;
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

function modelRef(model: IResolvedModel): IModelRef {
	return { provider: model.provider.id, model: model.entry.model };
}

function sameModel(left: IModelRef, right: IModelRef): boolean {
	return left.provider === right.provider && left.model === right.model;
}

function compactionRef(target: ICompactionTarget): ICompactionModel {
	return { ...modelRef(target.model), source: target.source, reasoning: target.reasoningEffort };
}

function validOptimizationAttempt(value: unknown): value is IOptimizationAttempt {
	if (!isRecord(value) || !isRecord(value.target) || !isRecord(value.conversation) || !isRecord(value.metrics)) return false;
	const { target, conversation, metrics } = value;
	return typeof target.provider === 'string' && typeof target.model === 'string' && typeof conversation.provider === 'string' && typeof conversation.model === 'string'
		&& (target.source === 'conversation' || target.source === 'global' || target.source === 'custom') && (target.reasoning === null || typeof target.reasoning === 'string')
		&& typeof metrics.separateCalibration === 'boolean' && [metrics.sharedUnits, metrics.before, metrics.inputTokens, metrics.contextWindow, metrics.compactionWindow, metrics.firstEstimate]
			.every(number => typeof number === 'number' && Number.isFinite(number) && number >= 0)
		&& [metrics.conversationRatio, metrics.chunkTokens, metrics.partialTokens, metrics.summaryShare]
			.every(number => number === undefined || typeof number === 'number' && Number.isFinite(number) && number >= 0);
}

function optimizationAttempt(target: ICompactionTarget, conversation: IResolvedModel, request: IOptimizationRequest): IOptimizationAttempt {
	const { sharedUnits, before, inputTokens, contextWindow, compactionWindow, firstEstimate, separateCalibration, chunkTokens, partialTokens, summaryShare } = request;
	return { target: compactionRef(target), conversation: modelRef(conversation), version: ESTIMATE_VERSION, inputProof: request.inputProof, metrics: { sharedUnits, before, inputTokens, contextWindow,
		compactionWindow, firstEstimate, separateCalibration, chunkTokens, partialTokens, summaryShare } };
}

function serviceTierOption(member: IMember): Pick<IModelRequest, 'serviceTier'> {
	return member.fastMode ? { serviceTier: 'priority' } : {};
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
