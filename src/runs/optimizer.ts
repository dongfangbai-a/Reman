import { compactionPrompt } from './compactionPrompt.ts';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { errorMessage } from '../common/errors.ts';
import { isRecord } from '../common/json.ts';
import { clipEnd } from '../common/text.ts';
import type { Database } from '../database/database.ts';
import type { IMember } from '../members/members.ts';
import type { Messages } from '../messages/messages.ts';
import type { IModelRef } from '../models/config.ts';
import { MEMORY_UPDATE_FAILED, LATEST_MEMORY, MEMORY_HARD_LIMIT, MEMORY_LIMIT, applyMemoryOperation, type Memories, type MemoryOperation } from '../members/memory.ts';
import type { Plans } from '../plans/plans.ts';
import { timeRangeText } from '../timeline/clock.ts';
import { addCounts, countContent, type IContentCounts } from '../timeline/counts.ts';
import { hasRefusal } from '../models/messageContent.ts';
import { hasVisibleOutput, messageText, type IModelOutputItem, type ILowReduction, type IOptimization, type IOptimizationRequestRecord, type Timeline, type TimelineItem } from '../timeline/timeline.ts';
import { searchableItemText } from '../tools/chat/searchHistory.ts';
import { compactionInput, developerMessage, foreignOutput, replayOutput, summaryMessage, userMessage, type ContextBuilder, type ContextUnit, type IUnitShape } from './context.ts';
import { externalBody, searchText } from './describe.ts';
import type { IFunctionTool } from '../models/client.ts';
import type { ContextSnapshots, IContextSnapshot } from './snapshots.ts';
import { estimateTokens } from './tokens.ts';

interface ICompactionTarget {
	readonly ref: IModelRef;
	readonly window: number;
	readonly crossModel: boolean;
	readonly dedicated: boolean;
	readonly omitImages?: (input: readonly object[]) => readonly object[];
}

export interface IOptimizationRequest {
	readonly input: object[];
	/** 实际发出的时间线在对话输入中原样连续保留了几个单元。 */
	readonly sharedUnits: number;
	/** 生成整理任务时读取的记忆正文，用于落地前识别并发修改。 */
	readonly memoryBefore: string;
	/** inputTokens 用校准值，before 是全部按估算算的输入。 */
	readonly inputTokens: number;
	readonly before: number;
	/** 对话窗口。 */
	readonly contextWindow: number;
	/** 压缩模型的窗口和首请求预算倍率。 */
	readonly compactionWindow: number;
	readonly compactionScale: number;
	readonly separateCalibration: boolean;
	/** 独立预算时保留整理前的对话倍率，供同模型首次分段和整理后的对话校准使用。 */
	readonly conversationRatio?: number;
	/** 最早一组不能拆开，连这组也放不下时不发请求。 */
	readonly overBudget: boolean;
	/** 首次实际带上的整份输入（含工具和任务说明）的原始估算，以及按校准口径预留的重问空间。 */
	readonly firstEstimate: number;
	readonly retryBudget: number;
	readonly textFormat: Record<string, unknown>;
	/** 这次可以处理的编号，和每个编号管着的内容，按先后排。 */
	readonly groups: ReadonlyMap<number, readonly ContextUnit[]>;
	readonly carriedNumbers: readonly number[];
	/** 上下文里全部的编号，包括不能处理的。 */
	readonly numbers: ReadonlySet<number>;
	/** 分段压缩：放不下全部内容，这次按先后只带了最早的一段，这是其中能处理的内容的估算。不分段时是 undefined。 */
	readonly chunkTokens: number | undefined;
	/**
	 * 分段压缩时，这次请求实际带上来的输入的估算（工具定义、开头、带上来的内容和任务说明）。
	 * 压缩请求报告的实际输入只对应这一份，和整份上下文的估算不能相除；不分段时是 undefined。
	 */
	readonly partialTokens: number | undefined;
	/** 能处理的摘要占上下文长度的比例超过了上限，这次必须处理其中一部分；没超过时是 undefined。 */
	readonly summaryShare: number | undefined;
}

type ContextOperation =
	| { readonly op: 'summarize'; readonly numbers: readonly number[]; readonly summary: string; readonly keywords: readonly string[] }
	| { readonly op: 'prune'; readonly numbers: readonly number[] };

/** 检查过的压缩方案：合规的操作，和不合规的地方。 */
export interface ICheckedProposal {
	readonly context: readonly ContextOperation[];
	readonly memory: readonly MemoryOperation[];
	readonly problems: readonly string[];
	/** 只按结构和上下文操作判断重问和回退。记忆问题单独处理。 */
	readonly contextInvalid: boolean;
	readonly memorySkipped?: boolean;
	/** 纠错指令空间不足时减少编号示例，时间线仍保留各类前 30 个。 */
	readonly problemLines?: (limit: number) => string[];
	/** 汇总前的问题数，不包含整体诊断。 */
	readonly problemCount?: number;
	/** 纯记忆方案的操作数，只用于纠错。 */
	readonly memoryOnly?: number;
	readonly omitReplay?: boolean;
	readonly lowReduction?: ILowReduction;
}

/** 上下文的各部分：开头和末尾的系统内容、工具定义、记忆，以及历史里的收到的内容、工具调用和结果、输出的文字和思考、摘要。 */
export type ContextCategory = 'system' | 'tools' | 'memory' | 'incoming' | 'toolCalls' | 'outputs' | 'summaries';

export interface IContextUsage {
	/** 下一次请求的输入，和 inputTokens 算出的一样。 */
	readonly usedTokens: number;
	/** 各部分的估算，按比例分摊到 usedTokens，加起来正好等于它。 */
	readonly categories: Readonly<Record<ContextCategory, number>>;
}

/** 校准用的锚点：一次完成的回复请求，同一份输入的估算和模型报告的实际输入 token。 */
interface IAnchor {
	/** 供应商 ID 和模型名；模型配置有误时没有锚点。 */
	readonly model: string;
	readonly estimate: number;
	readonly real: number;
}

/**
 * anchor 用内存中的对话锚点校准。record 用库中最近一次对话请求的实际输入加上之后新增的估算。
 * scaled 从整理记录恢复当前对话模型的校准比值，按最新可见内容折算。专用模型或图片转占位时
 * 沿用整理前的对话比值，其他同模型记录可以用整理请求的实际输入与估算之比。缺少依据时用 estimate。
 */
export type UsageBasis = 'anchor' | 'record' | 'scaled' | 'estimate';

export interface IMeasuredUsage {
	readonly tokens: number;
	readonly basis: UsageBasis;
	/** 原始校准比值，避免每轮应用非思考部分的下限后比值漂移。 */
	readonly ratio?: number;
}

/** 一个编号和它管着的内容：没调用工具的回复没有编号，跟着前面最近的编号。protected 是不能处理。 */
interface IGroup<T extends IUnitShape = IUnitShape> {
	readonly number: number;
	readonly units: T[];
	protected: boolean;
}

/** 压缩请求不超过上下文长度的这个比例，留下的给输出和兜底的第二次请求。 */
const REQUEST_RATIO = 0.8;
/** 跨模型无实测依据时，先按估算的 1.25 倍预留，首请求的原始估算最多占窗口 64%。 */
const INITIAL_CROSS_MODEL_SCALE = 1.25;
/** 一份方案里摘要的估算合计，要小于它们代替的和删掉的内容的这个比例才执行。 */
const MAX_SUMMARY_RATIO = 0.7;
/** 最近的内容不能处理：没看过的内容，和它前面按组往前累计到上下文长度这个比例的内容。 */
const RECENT_RATIO = 0.05;
/** 能处理的摘要超过上下文长度的这个比例时，这次必须合并、精简或删掉其中一部分。 */
const SUMMARY_SHARE_LIMIT = 0.25;
const MAX_MEMORY_EDITS = 4;
const MAX_REPLAY_PROBLEMS = 8;
const MAX_NUMBER_EXAMPLES = 30;
const MAX_FEEDBACK_CHARS = 1_500;
const MAX_REPLAY_TOKENS = 8_192;
/**
 * 校准比值（模型报告的实际输入 ÷ 同一份输入的估算）要在这个范围里才用来校准。
 * 超出说明模型报告的数字和估算对不上，倍数关系不可信：这时不校准，仍按「实际加上之后新增的估算」算。
 */
const CALIBRATION_MIN = 0.1;
const CALIBRATION_MAX = 3;
/** 锚点的估算小于这个数时不校准：内容太少时比值只是噪声。 */
const CALIBRATION_MIN_ESTIMATE = 1000;
/** 每条摘要最多留几个关键词，每个关键词最长多少字符：再长就是整句话了。 */
const MAX_KEYWORDS = 10;
const MAX_KEYWORD_LENGTH = 64;
/** 校验关键词时，被旧摘要代替的原文每批取多少条：只在前面的内容里没找全时才取，找全了就停。 */
const ORIGINALS_BATCH = 500;

/** 上下文压缩：估算长度、构造压缩请求、检查并执行模型给出的方案。 */
export class Optimizer {
	private readonly db: Database;
	private readonly timeline: Timeline;
	private readonly context: ContextBuilder;
	private readonly snapshots: ContextSnapshots;
	private readonly memories: Memories;
	private readonly messages: Messages;
	private readonly plans: Plans;
	private readonly currentModel: (member: IMember) => IModelRef | undefined;
	private readonly recentRatio: number;
	/** 每个成员最近一次完成的回复请求：同一份输入的估算，和模型报告的实际输入 token。用来校准之后的估算。 */
	private readonly anchors = new Map<string, IAnchor>();
	/** 刚发出、还没结束的回复请求：等模型报告用量。 */
	private readonly pendingAnchors = new Map<string, { readonly model: string; readonly estimate: number }>();

	constructor(
		db: Database, timeline: Timeline, context: ContextBuilder, snapshots: ContextSnapshots, memories: Memories, messages: Messages, plans: Plans,
		currentModel: (member: IMember) => IModelRef | undefined, recentRatio = RECENT_RATIO,
	) {
		this.db = db;
		this.timeline = timeline;
		this.messages = messages;
		this.context = context;
		this.snapshots = snapshots;
		this.memories = memories;
		this.plans = plans;
		this.currentModel = currentModel;
		this.recentRatio = recentRatio;
	}

	/**
	 * 一次回复请求发出前记下这次输入的估算，请求结束后由 noteRequestEnd 填上模型报告的实际输入 token。
	 * 不同模型、不同网关对同一份输入的计数差得多（有的不把思考摘要算进输入），用量以模型报告的数字为准，
	 * 估算只用来算之后变了多少。两者的比值超出 CALIBRATION_MIN..CALIBRATION_MAX 时不校准，见 measure。
	 */
	noteRequestStart(memberId: string, model: IModelRef, estimate: number): void {
		this.pendingAnchors.set(memberId, { model: `${model.provider}/${model.model}`, estimate });
	}

	/** 一次回复请求结束：报告了输入用量就成为新的锚点；没报告（出错、停止、模型不说）就丢掉这次，仍用上一次的。 */
	noteRequestEnd(memberId: string, inputTokens: number | undefined): void {
		const pending = this.pendingAnchors.get(memberId);
		this.pendingAnchors.delete(memberId);
		// 报告 0 的不当锚点（有些网关在流式或出错路径上报 0）：它会覆盖掉上一个可用的锚点，把用量推到库里记录或全部估算。
		if (pending && inputTokens !== undefined && inputTokens > 0) this.anchors.set(memberId, { ...pending, real: inputTokens });
	}

	forget(memberId: string): void {
		this.anchors.delete(memberId);
		this.pendingAnchors.delete(memberId);
	}

	/** 最近一次压缩生效的时间，没压缩过是 0。 */
	private optimizedAt(memberId: string): number {
		return this.db.get<{ optimized_at: number }>('SELECT optimized_at FROM member_states WHERE member_id = ?', memberId)?.optimized_at ?? 0;
	}

	/**
	 * 下一次请求的输入长度：以最近一次请求模型报告的实际输入为准，之后的增减按估算的变化乘上校准比值（实际 ÷ 估算）。
	 * 压缩生效后也一样：估算变短多少，就按比值折算成实际变短多少，不用回到整体估算。units 是已经拼好的上下文，同一时刻要用好几次时只拼一次。
	 */
	inputTokens(member: IMember, prefix: readonly object[], units: readonly IUnitShape[] = this.context.unitInfos(member.memberId), tools?: readonly IFunctionTool[]): number {
		return this.measure(member, prefix, units, tools).tokens;
	}

	/** 预览和整理共用对话侧的用量与校准依据，和成员页的上下文环一致。 */
	measured(member: IMember, prefix: readonly object[], units: readonly IUnitShape[], tools?: readonly IFunctionTool[]): IMeasuredUsage {
		return this.measure(member, prefix, units, tools);
	}

	/** 上下文用量和各部分的分布。各部分是估算，按比例分摊到 inputTokens 算出的输入上。 */
	usage(member: IMember, prefix: readonly object[], units: readonly IUnitShape[] = this.context.unitInfos(member.memberId), snapshot = this.snapshots.current(member)): IContextUsage {
		const inputTokens = this.measure(member, prefix, units, snapshot.tools).tokens;
		const memorySection = this.context.memorySection(member, snapshot);
		const memory = memorySection ? estimateTokens([userMessage(memorySection)]) : 0;
		const estimates: Record<ContextCategory, number> = {
			system: Math.max(0, estimateTokens(prefix) - memory),
			tools: estimateTokens(snapshot.tools),
			memory,
			incoming: 0, toolCalls: 0, outputs: 0, summaries: 0,
		};
		// 各部分用每个单元拼输入时算好的估算（见 unitTokens），这里不再重新估一遍。
		for (const unit of units) {
			estimates.incoming += unit.tokens.incoming;
			estimates.summaries += unit.tokens.summaries;
			estimates.toolCalls += unit.tokens.toolCalls;
			estimates.outputs += unit.tokens.outputs;
		}
		return { usedTokens: inputTokens, categories: distribute(estimates, inputTokens) };
	}

	private measure(member: IMember, prefix: readonly object[], units: readonly IUnitShape[], tools?: readonly IFunctionTool[]): IMeasuredUsage {
		const anchor = this.anchors.get(member.memberId);
		// 三条路都要和当前模型比。currentModel 每次调用都要重读 models.json 并解密 key，这里只取一次，三条路看到的也是同一个模型。
		const current = this.currentModel(member);
		// 换了模型就不拿旧模型的比值来校准：它来自另一种计数方式。
		if (anchor && anchor.model === modelKey(current) && anchor.estimate >= CALIBRATION_MIN_ESTIMATE) {
			const ratio = anchor.real / anchor.estimate;
			if (ratio >= CALIBRATION_MIN && ratio <= CALIBRATION_MAX) {
				return { tokens: this.calibratedTokens(member, prefix, units, ratio, tools), basis: 'anchor', ratio };
			}
		}
		// 没有可用的锚点（运行时刚启动、模型没报告过用量、报告的数字和估算对不上）：按库里的记录算。
		// 只认当前模型做的请求：换了模型就不拿旧模型报的数字当基数（它来自另一种计数方式，偏低会漏掉该压缩的时机），
		// 和锚点、压缩记录折算两条路的挡板一致。报告 0 的也不要：有些网关在流式或出错路径上报 0，基数就成了 0。
		// 压缩之后那次请求的用量不能再当已知长度，整体估算。
		// 最近的请求按运行、再按请求倒序找：一个成员同时只有一次运行，顺序和按请求 ID 排一样，沿着索引碰到第一条就停；
		// 直接按请求 ID 排要先取出这个成员的全部请求再排序，请求越多越慢。下面找最后一次完成的回复请求也一样。
		// 切回老模型后的第一个窗口里，这条查询要往前扫过中间那些别的模型的请求，有一次当前模型的请求后恢复。
		// input_tokens > 0 挡不住被手改成文本的行（SQLite 里 'abc' > 0 为真），要在 WHERE 里按存储类型筛掉：
		// 只在取出来之后判断的话，最新的一条是文本时就会停在那里，更旧的有效记录被遮住。integer 和 real 都要（库里的数字是 real）。
		const last = current ? this.db.get<{ input_tokens: number; seen_through_item_id: number; ended_at: number }>(`
			SELECT request.input_tokens, request.seen_through_item_id, request.ended_at FROM model_requests request
			JOIN runs run ON run.run_id = request.run_id
			WHERE run.member_id = ? AND request.kind = 'response' AND request.status = 'completed' AND request.input_tokens > 0
				AND typeof(request.input_tokens) IN ('integer', 'real')
				AND request.provider = ? AND request.model = ?
			ORDER BY run.run_id DESC, request.request_id DESC LIMIT 1
		`, member.memberId, current.provider, current.model) : undefined;
		if (last && Number.isFinite(last.input_tokens) && last.ended_at > this.optimizedAt(member.memberId)) {
			// 预览用负 ID 表示即将追加的说明，它们也晚于上次请求。
			const tokens = last.input_tokens + totalTokens(units.filter(unit => unit.itemIds.some(itemId => itemId < 0 || itemId > last.seen_through_item_id)));
			return { tokens, basis: 'record', ratio: calibrationRatio(tokens, this.estimate(member, prefix, units, tools)) };
		}
		// 压缩之后、还没有新的请求（运行时刚启动，内存里没有锚点，库里的回复请求又都结束在压缩之前）：
		// 从成功记录恢复对话侧校准比值。专用模型报的数字不能用作对话模型的实测值。
		// 不这样做的话会回到全部估算：实测一个成员重启后显示 1.5M，模型报告的实际约 41 万，偏高 3.7 倍，
		// 每轮运行结束都误判成「到了七成」，陷入反复压缩。
		const ratio = this.scaledAfterCompaction(member, current);
		if (ratio !== null) return { tokens: this.calibratedTokens(member, prefix, units, ratio, tools), basis: 'scaled', ratio };
		return { tokens: this.fixedTokens(member, prefix, tools) + totalTokens(units), basis: 'estimate' };
	}

	/** 反馈和重启后的校准都只取最近一条完成的记录。 */
	private lastCompleted(memberId: string) {
		// json_extract 遇到非法 JSON 会直接报错（不是返回 NULL），所以先过 json_valid：一条坏 payload 不能让整个成员的用量查询都抛。
		const row = this.db.get<{ payload: string }>(`
			SELECT payload_json AS payload FROM timeline_items
			WHERE member_id = ? AND kind = 'optimization'
				AND json_extract(CASE WHEN payload_json IS NOT NULL AND json_valid(payload_json) THEN payload_json END, '$.status') = 'completed'
			ORDER BY item_id DESC LIMIT 1
		`, memberId);
		if (!row) return null;
		let parsed: unknown;
		try {
			parsed = JSON.parse(row.payload);
		} catch {
			return null;
		}
		// 合法 JSON 但形状不对的记录（旧数据、手改过）同样不能用：下面每一处读取都按「可能是别的形状」处理。
		return parsed && typeof parsed === 'object' ? parsed as { conversationCalibration?: IOptimization['conversationCalibration']; compactionRatio?: unknown; estimate?: unknown; requests?: unknown; partialTokens?: unknown; appliedRequestId?: unknown; lowReduction?: Partial<ILowReduction> } : undefined;
	}

	/**
	 * 取压缩后可用的对话校准比值。专用模型用独立保存的对话侧记录。
	 * 默认跟随对话的同模型请求和旧记录仍按当时实际输入与对应估算折算。
	 */
	private scaledAfterCompaction(member: IMember, current: IModelRef | undefined): number | null {
		const record = this.lastCompleted(member.memberId);
		// 跨模型整理的请求用量只属于压缩模型，即使后来切换对话模型也不能用它折算。
		const saved = record?.conversationCalibration;
		if (saved !== undefined) {
			if (!saved || !current || saved.provider !== current.provider || saved.model !== current.model
				|| !Number.isSafeInteger(saved.throughItemId) || saved.throughItemId <= 0 || saved.throughItemId > this.timeline.latestItemId(member.memberId)
				|| !Number.isFinite(saved.tokens) || saved.tokens < 0 || !validRatio(saved.ratio)) return null;
			return saved.ratio;
		}
		const estimate = record?.estimate && typeof record.estimate === 'object' ? record.estimate as { before?: unknown } : undefined;
		const requests = Array.isArray(record?.requests)
			? record.requests.filter((request): request is { requestId?: unknown; inputTokens?: unknown } => !!request && typeof request === 'object')
			: [];
		if (requests.length === 0) return null;
		// 采用的请求标明模型。旧记录取首个请求，同一轮都用同一个模型。
		// 和现在用的模型不是一个就不折算：比值来自另一种计数方式，拿它乘现在的估算可能低估好几倍。
		const applied = record?.appliedRequestId === undefined ? undefined : requests.find(request => request.requestId === record.appliedRequestId);
		const requestId = applied?.requestId ?? requests[0]!.requestId;
		const made = Number.isInteger(requestId)
			? this.db.get<{ provider: string; model: string }>('SELECT provider, model FROM model_requests WHERE request_id = ?', requestId as number)
			: undefined;
		const key = modelKey(current);
		if (!key || !made || `${made.provider}/${made.model}` !== key) return null;
		if (validRatio(record?.compactionRatio)) return record.compactionRatio;
		// 分母要和压缩请求报告的实际输入是同一份输入：不分段时是整份上下文的估算（before），
		// 分段时请求只带了最早一段，用记录里存的那一份（partialTokens）。
		// 旧的分段记录没有这一项，只能拿 before 当分母：分子分母不是同一份输入，会低估一次，下次压缩或回复请求后恢复。
		// 不合规后重问的分子对应 retryInput，比 partialTokens 大，比值偏高，方向安全。
		const partial = record?.partialTokens;
		const denominator = partial === undefined ? estimate?.before : partial;
		if (!Number.isFinite(denominator) || (denominator as number) < CALIBRATION_MIN_ESTIMATE) return null;
		// 回退时不能用被拒绝的第二份方案报告的输入。旧记录沿用最后一个有效值。
		const real = (applied ? [applied] : requests).flatMap(request => Number.isFinite(request.inputTokens) ? [request.inputTokens as number] : []).at(-1);
		if (real === undefined) return null;
		return calibrationRatio(real, denominator as number) ?? null;
	}

	/** 按当前可见单元重算，覆盖上次整理后到达的内容、计划、记忆和快照变化。 */
	calibratedTokens(member: IMember, prefix: readonly object[], units: readonly IUnitShape[], ratio: number, tools?: readonly IFunctionTool[]): number {
		// 压缩把思考压掉后，平均比值可能低估其余内容，以下限保护。
		const fixed = this.fixedTokens(member, prefix, tools);
		const { other, thinking } = splitTokens(units);
		return Math.max(0, Math.round(Math.max(ratio * (fixed + other + thinking), fixed + other)));
	}

	/**
	 * 全部按估算算的输入长度，不用模型报告的用量。比较压缩前后有没有变短时用它：实际用量和估算可能差得多，
	 * 拿压缩前的实际用量和压缩后的估算比，变短了也会被当成没变短。
	 */
	estimate(member: IMember, prefix: readonly object[], units: readonly IUnitShape[] = this.context.unitInfos(member.memberId), tools?: readonly IFunctionTool[]): number {
		return this.fixedTokens(member, prefix, tools) + totalTokens(units);
	}

	/** 每次请求都有的固定内容的估算：工具定义，开头的规则、设定、记忆、运行环境和通讯录。 */
	fixedTokens(member: IMember, prefix: readonly object[], tools = this.snapshots.current(member).tools): number {
		return estimateTokens(tools) + estimateTokens(prefix);
	}

	/** 有没有可以压缩的内容：最近的内容以外还有别的。 */
	canOptimize(memberId: string, contextWindow: number, units: readonly IUnitShape[] = this.context.unitInfos(memberId)): boolean {
		return this.groups(memberId, units, contextWindow).some(group => !group.protected);
	}

	/** 按编号分组，标出不能处理的最近的内容。界线每次按当时算：成员看到了哪里，最后一次完成的回复请求是哪次。 */
	private groups<T extends IUnitShape>(memberId: string, units: readonly T[], contextWindow: number): IGroup<T>[] {
		const seenThrough = this.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)?.seen_through_item_id ?? 0;
		const lastRequestId = this.db.get<{ request_id: number }>(`
			SELECT request.request_id FROM model_requests request JOIN runs run ON run.run_id = request.run_id
			WHERE run.member_id = ? AND request.kind = 'response' AND request.status = 'completed' ORDER BY run.run_id DESC, request.request_id DESC LIMIT 1
		`, memberId)?.request_id ?? 0;
		return groupUnits(units, seenThrough, lastRequestId, contextWindow * this.recentRatio);
	}

	/** 最近一次可信的压缩用量，或更近的一次上游超窗。只读预算字段，跳过无关错误和中止。 */
	private compactionHistory(memberId: string, target: ICompactionTarget) {
		return this.db.get<{ ratio: number | null; rejected: number | null }>(`
			SELECT json_extract(payload_json, '$.compactionRatio') AS ratio,
				json_extract(payload_json, '$.compactionOverflow.firstEstimate') AS rejected
			FROM timeline_items
			WHERE member_id = ? AND kind = 'optimization' AND CASE WHEN json_valid(payload_json) THEN
				json_extract(payload_json, '$.compactionModel.provider') = ? AND json_extract(payload_json, '$.compactionModel.model') = ?
				AND CASE json_extract(payload_json, '$.status')
					WHEN 'completed' THEN json_type(payload_json, '$.compactionRatio') IN ('real', 'integer')
						AND ratio BETWEEN ? AND ?
					WHEN 'failed' THEN json_extract(payload_json, '$.compactionOverflow.window') = ?
						AND json_type(payload_json, '$.compactionOverflow.firstEstimate') = 'integer' AND rejected BETWEEN 1 AND ?
				END END
			ORDER BY item_id DESC LIMIT 1`, memberId, target.ref.provider, target.ref.model, CALIBRATION_MIN, CALIBRATION_MAX, target.window, Number.MAX_SAFE_INTEGER);
	}

	/**
	 * 压缩请求：沿用对话的分组和快照，按目标模型准备输入，末尾追加任务。请求不超过压缩窗口的八成。
	 * 放不下时按先后从最早的开始带，带到放不下为止（分段压缩），至少带一组能处理的。
	 * 没有可以处理的内容时返回 undefined。
	 */
	request(
		member: IMember, prefix: readonly object[], contextWindow: number, units: readonly ContextUnit[] = this.context.units(member.memberId),
		inputTokens = this.inputTokens(member, prefix, units), target?: ICompactionTarget, snapshot: IContextSnapshot = this.snapshots.current(member),
		original?: { readonly groups: ReadonlySet<number>; readonly carried: ReadonlySet<number>; readonly partial: boolean },
	): IOptimizationRequest | undefined {
		const groups = this.groups(member.memberId, units, contextWindow);
		if (original) {
			for (const group of groups) group.protected = !original.groups.has(group.number);
		}
		const open = groups.filter(group => !group.protected);
		if (open.length === 0) return undefined;
		const compactionWindow = target?.window ?? contextWindow;
		const limit = compactionWindow * REQUEST_RATIO;
		const { freedPercent, afterPercent } = this.lastCompleted(member.memberId)?.lowReduction ?? {};
		const feedback = typeof freedPercent === 'number' && typeof afterPercent === 'number' && Number.isFinite(freedPercent) && Number.isFinite(afterPercent)
			? compactionPrompt.previousReduction(clampPercent(freedPercent), clampPercent(afterPercent)) : undefined;
		const memoryBefore = this.memories.read(member.memberId);
		const memory = memoryTask(memoryBefore, snapshot.memory);
		const fixed = this.fixedTokens(member, prefix, snapshot.tools);
		const before = fixed + totalTokens(units);
		// 分组和校验始终引用原始单元。按目标模型重放时只替换要发的输入和预算，不改变内容编号或对话侧估算。
		const converted = new Map<ContextUnit, { input: readonly object[]; tokens: number }>();
		if (target) {
			for (const unit of units) {
				const replay = target.crossModel ? compactionInput(unit, target.ref) : unit.input;
				const input = target.omitImages && hasImages(unit) ? target.omitImages(replay) : replay;
				if (input !== unit.input) converted.set(unit, { input, tokens: estimateTokens(input) });
			}
		}
		const cost = (unit: ContextUnit) => converted.get(unit)?.tokens ?? unit.tokens.other + unit.tokens.thinking;
		const groupCost = (group: IGroup<ContextUnit>) => group.units.reduce((sum, unit) => sum + cost(unit), 0);
		const targetEstimate = converted.size ? units.reduce((sum, unit) => sum + cost(unit), fixed) : before;
		const separate = target && (target.dedicated || converted.size > 0);
		const conversationRatio = separate ? this.measured(member, prefix, units, snapshot.tools).ratio : undefined;
		const history = target && this.compactionHistory(member.memberId, target);
		// 同模型可以借用对话倍率。跨模型即使模型同名也独立起算，且两者都只乘实际要发的内容。
		const initial = target?.crossModel ? INITIAL_CROSS_MODEL_SCALE : conversationRatio ?? 1;
		let scale = separate ? Math.max(1, history?.ratio ?? initial) : budgetScale(inputTokens, before);
		// 上游没有给出用量也能缩段。把被拒的首请求估算当作窗口上界，下次至多带它的八成。
		// 不把该上界写成实测值。重复超窗继续缩小，取得有效压缩用量后自然解除。
		if (history?.rejected) scale = Math.max(scale, compactionWindow / history.rejected);
		const targetTokens = separate || history?.rejected ? Math.ceil(scale * targetEstimate) : inputTokens;
		// 整份历史已经校准，只换算新增的说明。分段时按实际带上的前缀和说明一起换算。
		const measure = (included: typeof groups, carried: number) => {
			const partial = original?.partial ?? included.length < groups.length;
			const processable = partial ? included.filter(group => !group.protected) : open;
			const share = summaryShare(processable, contextWindow);
			const boundary = included.find(group => group.protected)?.number;
			const task = developerMessage(this.taskText(memory, feedback, { boundary, partial, share, included: included.length, eligible: processable.length }));
			const instruction = estimateTokens([task]);
			const firstEstimate = carried + instruction;
			const measured = partial ? Math.ceil(scale * firstEstimate) : targetTokens + Math.ceil(scale * instruction);
			return { partial, processable, share, task, firstEstimate, measured };
		};
		let included = original ? groups.filter(group => original.carried.has(group.number)) : groups;
		let plan = measure(included, original ? included.reduce((sum, group) => sum + groupCost(group), fixed) : targetEstimate);
		if (!original && plan.measured > limit && groups.length > 1) {
			// 先按分段说明的最小长度选最长前缀，至少留一组。界线和摘要占比取决于最后带了哪些组。
			const minTask = estimateTokens([developerMessage(this.taskText(memory, feedback, { partial: true }))]);
			let carried = fixed;
			included = [];
			for (let i = 0; i < groups.length - 1; i++) {
				const group = groups[i]!;
				const next = carried + groupCost(group);
				if (i > 0 && Math.ceil(scale * (next + minTask)) > limit) break;
				included.push(group);
				carried = next;
			}
			for (;;) {
				plan = measure(included, carried);
				if (plan.measured <= limit || included.length === 1) break;
				carried -= groupCost(included.pop()!);
			}
		}
		const { partial, processable, share, task, firstEstimate, measured } = plan;
		// 任务说明是运行时的指令，用 developer 角色：上下文里用户说过的话同样是 user 消息，任务不能和它们同级。
		// 位置必须在末尾：缓存按前缀匹配，挪到开头就全失效了。
		const carriedUnits = partial ? included.flatMap(group => group.units) : units;
		const carried = carriedUnits.flatMap(unit => converted.get(unit)?.input ?? unit.input);
		let sharedUnits = 0;
		if (!target?.crossModel) {
			for (const unit of carriedUnits) {
				if (unit !== units[sharedUnits] || converted.has(unit)) break;
				sharedUnits++;
			}
		}
		return {
			input: [...prefix, ...carried, task], sharedUnits, memoryBefore,
			inputTokens, contextWindow, before, compactionWindow, compactionScale: scale, separateCalibration: !!separate, conversationRatio,
			overBudget: measured > limit, firstEstimate, retryBudget: compactionWindow - measured,
			textFormat: OUTPUT_FORMAT,
			groups: new Map(processable.map(group => [group.number, group.units])),
			carriedNumbers: included.map(group => group.number),
			numbers: new Set(groups.map(group => group.number)),
			chunkTokens: partial ? processable.reduce((sum, group) => sum + tokensOf(group), 0) : undefined,
			// 分段时记下这次实际带上来的输入的估算：折算时的分母要和请求报告的实际是同一份输入。
			partialTokens: partial ? firstEstimate : undefined,
			summaryShare: share,
		};
	}

	/** 先检查压缩，再试算长期记忆。即使服务仅保证 JSON，也不接受缺少任一数组的旧方案。 */
	check(memberId: string, request: Pick<IOptimizationRequest, 'groups' | 'numbers' | 'summaryShare' | 'chunkTokens' | 'before' | 'inputTokens' | 'contextWindow'>, output: readonly IModelOutputItem[], allowMemory = true): ICheckedProposal {
		const pr = compactionPrompt.problems;
		const reject = (message: string): ICheckedProposal => ({ context: [], memory: [], contextInvalid: true, problems: [message] });
		const calls = output.filter(item => item.type === 'function_call');
		if (calls.length > 0) {
			const names = [...new Set(calls.map(item => String(item['name'] ?? '?')))];
			return reject(pr.toolCalled(clipEnd(names.join(pr.listSeparator), 200)));
		}
		// 拒绝原因即使恰好是合法的方案 JSON，也只能作为说明展示。
		if (output.some(item => item.type === 'message' && hasRefusal(item['content']))) {
			return { ...reject(pr.refusal), omitReplay: true };
		}
		let plan: unknown;
		try {
			plan = JSON.parse(outputText(output));
		} catch {
			return reject(pr.invalidJson);
		}
		if (!isRecord(plan)) return { ...reject(pr.invalidStructure), omitReplay: true };
		const { ops, memory } = plan;
		// 只为诊断统计纯记忆输出，不把错放在 ops 里的操作转换成可执行的记忆修改。
		const isEdit = (item: unknown) => isRecord(item) && (item.op === 'memory_add' || item.op === 'memory_replace');
		const hasOnlyEdits = (value: unknown) => Array.isArray(value) && value.every(isEdit);
		const extraFields = Object.keys(plan).some(key => key !== 'ops' && key !== 'memory');
		const count = (Array.isArray(ops) ? ops.length : 0) + (Array.isArray(memory) ? memory.length : 0);
		if (count && (ops === undefined || hasOnlyEdits(ops)) && (memory === undefined || hasOnlyEdits(memory))) {
			const problems = extraFields ? [pr.invalidStructure, pr.memoryOnly(count)] : [pr.memoryOnly(count)];
			if (count > MAX_MEMORY_EDITS) problems.push(pr.memoryLimit(count, MAX_MEMORY_EDITS));
			return { context: [], memory: [], contextInvalid: true, problems, memoryOnly: count, omitReplay: true };
		}
		if (!Array.isArray(ops) || !Array.isArray(memory) || extraFields) {
			return { ...reject(pr.invalidStructure), omitReplay: true };
		}
		const context: ContextOperation[] = [];
		const problems = new ContextProblems();
		if (!ops.length) return reject(pr.missingCompaction);
		const used = new Set<number>();
		for (const op of ops) {
			if (!isRecord(op) || (op.op !== 'summarize' && op.op !== 'prune')) {
				problems.count('invalidOps');
				continue;
			}
			const numbers = Array.isArray(op['ids']) ? [...new Set(op['ids'].map(toNumber))] : [];
			if (!numbers.length || numbers.some(number => !Number.isSafeInteger(number))) {
				problems.count('idsNeedNumbers');
				continue;
			}
			let invalid = false;
			for (const number of numbers) {
				if (!request.groups.has(number)) {
					const kind = request.numbers.has(number) ? 'notProcessable' : 'notExist';
					problems.number(kind, number);
				} else if (used.has(number)) {
					problems.number('duplicated', number);
				} else continue;
				invalid = true;
			}
			if (invalid) continue;
			if (op['op'] === 'summarize') {
				const summary = typeof op['summary'] === 'string' ? op['summary'].trim() : '';
				if (!summary) {
					problems.count('emptySummary');
					continue;
				}
				context.push({ op: 'summarize', numbers, summary, keywords: readKeywords(op['keywords']) });
			} else {
				context.push({ op: 'prune', numbers });
			}
			numbers.forEach(number => used.add(number));
		}
		if (!context.length) return { context: [], memory: [], ...problems.result([], pr.noUsableContext) };
		const unitsOf = (operation: ContextOperation) => operation.numbers.flatMap(number => request.groups.get(number)!);
		if (request.summaryShare !== undefined && !context.some(operation => unitsOf(operation).some(unit => unit.kind === 'summary'))) {
			problems.general.push(pr.summariesUnhandled(percent(request.summaryShare)));
		}
		// 摘要的长度按整份方案算，不能靠跳过某一条满足：不够短时一条都不执行。放在最前面，压缩失败时的报错只取前几条。
		const replaced = totalTokens(context.flatMap(unitsOf));
		const summaries = context.flatMap(operation => operation.op === 'summarize'
			? summaryMessage({ text: operation.summary, keywords: operation.keywords, ...timeRange(unitsOf(operation)) }, 0) : []);
		const written = estimateTokens(summaries);
		if (summaries.length && written >= replaced * MAX_SUMMARY_RATIO) {
			problems.general.unshift(pr.summariesNotShorter);
			return { context: [], memory: [], ...problems.result([]) };
		}
		const edits = this.checkMemory(memberId, memory, allowMemory);
		const checked = { context, memory: edits.operations, ...problems.result(edits.problems) };
		// 记忆整组跳过也照常判断压缩幅度，有效的压缩操作仍可作为备选。
		if (request.chunkTokens === undefined && !checked.contextInvalid) {
			let remaining = 0;
			for (const [number, units] of request.groups) if (!used.has(number)) remaining += totalTokens(units);
			const lowReduction = assessReduction(request, replaced - written, remaining);
			if (lowReduction) return { ...checked, lowReduction };
		}
		return checked;
	}

	/** 记忆可以依赖前面的修改。任何一项无效都丢弃整组，不能只执行其中的有效项。 */
	private checkMemory(memberId: string, edits: readonly unknown[], allowed: boolean): { operations: MemoryOperation[]; problems: string[] } {
		const pr = compactionPrompt.problems;
		if (!edits.length) return { operations: [], problems: [] };
		if (!allowed) return { operations: [], problems: [pr.memoryForbidden] };
		if (edits.length > MAX_MEMORY_EDITS) return { operations: [], problems: [pr.memoryLimit(edits.length, MAX_MEMORY_EDITS)] };
		const operations = edits.map((edit): MemoryOperation | undefined => {
			if (!isRecord(edit)) return undefined;
			const fields = Object.keys(edit).length;
			if (edit.op === 'memory_add' && fields === 2 && typeof edit.text === 'string') return { op: 'add', text: edit.text };
			if (edit.op === 'memory_replace' && fields === 3 && typeof edit.old_text === 'string' && typeof edit.new_text === 'string') {
				return { op: 'replace', oldText: edit.old_text, newText: edit.new_text };
			}
			return undefined;
		});
		const { problems } = simulateMemory(this.memories.read(memberId), operations);
		return { operations: problems.length ? [] : operations.filter(op => op !== undefined), problems };
	}

	/** 重问保留第一次的完整输入。异常方案只反馈问题，纯记忆方案的纠错还要禁写记忆。 */
	retryInput(
		request: IOptimizationRequest, output: readonly IModelOutputItem[],
		proposal: Pick<ICheckedProposal, 'problems' | 'memoryOnly' | 'omitReplay' | 'problemLines' | 'memorySkipped'>, retryReason?: string, reportedInput?: number,
		mode?: NonNullable<IOptimizationRequestRecord['retryMode']>, crossModel = false,
	): { input: object[]; mode: NonNullable<IOptimizationRequestRecord['retryMode']> } | undefined {
		const t = compactionPrompt;
		// 普通重问仍允许记忆修改。先为每类问题和结尾留空间，必要时仅缩短编号列表。
		const feedback = (omitted: boolean) => {
			const tail = `\n\n${t.retryTail}`;
			const limit = MAX_FEEDBACK_CHARS - tail.length;
			const format = (issues: readonly string[]) => [
				...omitted ? [t.replayOmitted] : [], retryReason ?? t.retryHead,
				...issues.map(problem => `- ${problem}`),
				...proposal.memorySkipped ? [t.retryMemory(MAX_MEMORY_EDITS)] : [],
			].join('\n');
			let head = proposal.memoryOnly ? t.retryWithoutMemory(proposal.memoryOnly) : format(proposal.problems);
			if (proposal.problemLines && head.length > limit) {
				for (let n = MAX_NUMBER_EXAMPLES - 1; n >= 0 && head.length > limit; n--) head = format(proposal.problemLines(n));
			}
			return developerMessage((head.length > limit ? clipEnd(head, limit - 2) : head) + tail);
		};
		const reported = reportedInput !== undefined && Number.isFinite(reportedInput) && reportedInput > 0 ? reportedInput : 0;
		const budget = Math.min(request.retryBudget, request.compactionWindow - reported);
		const scale = Math.max(request.compactionScale, budgetScale(reported, request.firstEstimate));
		// 有效的低压缩方案沿用原有重问预算。若原文含无效记忆，异常回放仍受大小限制。
		const validBackup = !!retryReason && !proposal.memorySkipped;
		if ((mode === undefined && !proposal.omitReplay && !proposal.memoryOnly) || mode === 'full') {
			// 思考和文字一起带回，工具调用配齐未执行结果。放不下时整体省略，避免留下孤立调用。
			const replayed = output.filter(item => item.type === 'reasoning' || item.type === 'message');
			const calls = output.filter(item => item.type === 'function_call');
			const replay = [
				...hasVisibleOutput(replayed) ? replayed.flatMap(item => {
					const value = crossModel ? foreignOutput(item) : replayOutput(item);
					return value ? [value] : [];
				}) : [],
				...calls.map(replayOutput),
				...calls.map(item => ({ type: 'function_call_output', call_id: String(item['call_id']), output: t.toolNotRun })),
			];
			// 已提交的重问沿用原方式，预算只用于决定新的重问。
			if (mode === 'full') return { input: [...request.input, ...replay, feedback(false)], mode };
			const tokens = estimateTokens(replay);
			const withinLimit = validBackup || Math.ceil(scale * tokens) <= Math.min(MAX_REPLAY_TOKENS, request.compactionWindow * 0.05);
			if (replay.length && withinLimit) {
				const message = feedback(false);
				if (Math.ceil(scale * (tokens + estimateTokens([message]))) < budget) {
					return { input: [...request.input, ...replay, message], mode: 'full' };
				}
			}
		}
		if (validBackup && mode === undefined) return undefined;
		const message = feedback(true);
		if (mode === undefined && Math.ceil(scale * estimateTokens([message])) >= budget) return undefined;
		return { input: [...request.input, message], mode: mode ?? (proposal.memoryOnly ? 'context_only' : 'feedback_only') };
	}

	/**
	 * 执行检查过的方案里合规的操作，之后刷新记忆的快照，工具列表、运行环境和通讯录的快照下次请求重新生成。
	 * 最后看要不要放回计划：计划没做完、最近一份计划原文又被这次处理掉了时，在时间线末尾放回一条计划说明。
	 */
	apply(memberId: string, request: Pick<IOptimizationRequest, 'groups' | 'memoryBefore'>, proposal: ICheckedProposal): string[] {
		const order = new Map([...request.groups.keys()].map((number, index) => [number, index]));
		return this.db.transaction(() => {
			// 核对关键词或等待第二次请求期间用户可能改过记忆。写入前按最新内容重新试算整组。
			const currentMemory = this.memories.read(memberId);
			const memory = simulateMemory(currentMemory, proposal.memory);
			if (proposal.memory.length && !memory.problems.length && currentMemory !== request.memoryBefore) {
				memory.problems.push('Long-term memory changed after this request. The proposed memory edits were skipped.');
			}
			if (proposal.context.length && proposal.memory.length && !memory.problems.length) {
				this.memories.write(memberId, memory.text, 'compaction');
				this.timeline.appendMemoryChange(memberId, { operations: proposal.memory, length: memory.text.length });
			}
			// 之后是摘要，最后是这次的删除记录：一次压缩的删除合成一条，记下删掉了哪些内容。
			const pruned: IContentCounts[] = [];
			for (const operation of proposal.context) {
				const units = [...operation.numbers].sort((left, right) => order.get(left)! - order.get(right)!).flatMap(number => request.groups.get(number)!);
				const items = units.flatMap((unit): readonly TimelineItem[] => unit.items);
				const itemIds = items.map(item => item.itemId);
				const oldSummaryIds = items.flatMap(item => item.kind === 'summary' ? [item.itemId] : []);
				if (operation.op === 'prune') {
					this.timeline.setContextState(memberId, itemIds, 'pruned', null);
					this.timeline.pruneSummarized(memberId, oldSummaryIds);
					pruned.push(countContent(items));
				} else {
					const summaryItemId = this.timeline.appendSummary(memberId, {
						text: operation.summary, keywords: operation.keywords, anchorContentNumber: anchorOf(units[0]!), ...timeRange(units), counts: countContent(items),
					});
					this.timeline.setContextState(memberId, itemIds, 'summarized', summaryItemId);
					this.timeline.repointSummarized(memberId, oldSummaryIds, summaryItemId);
				}
			}
			if (pruned.length > 0) this.timeline.appendPruning(memberId, { counts: addCounts(pruned) });
			if (proposal.context.length > 0) {
				this.db.run('UPDATE member_states SET optimized_at = ? WHERE member_id = ?', Date.now(), memberId);
				this.plans.restore(memberId);
			}
			return memory.problems;
		});
	}

	/**
	 * 核对方案里每条摘要的关键词，只留在被代替的内容里查得到的（运行时设计第 5 部分「压缩」）。在执行方案之前、事务之外做：
	 * 旧摘要代替的原文可能很多，分批取，批与批之间让出主线程，运行时照常响应别的请求。
	 */
	async verifyKeywords(memberId: string, request: Pick<IOptimizationRequest, 'groups'>, proposal: ICheckedProposal, signal: AbortSignal): Promise<ICheckedProposal> {
		const context: ContextOperation[] = [];
		for (const operation of proposal.context) {
			if (operation.op === 'summarize' && operation.keywords.length > 0) {
				const items = operation.numbers.flatMap(number => request.groups.get(number)!).flatMap((unit): readonly TimelineItem[] => unit.items);
				context.push({ ...operation, keywords: await this.foundKeywords(memberId, items, operation.keywords, signal) });
			} else {
				context.push(operation);
			}
		}
		return { ...proposal, context };
	}

	/**
	 * 摘要的关键词里，在被代替的内容中查得到的那些，顺序不变：用查历史匹配的正文比对，不区分大小写。
	 * 被代替的旧摘要用它们代替的原文比对，不用旧摘要的文字。按开销从小到大找，关键词都找到了就停：
	 * 旧摘要自己的关键词核对过，在它代替的原文里查得到，直接算数；再看这次处理的内容和它们收发的消息；最后才分批取旧摘要的原文。
	 */
	private async foundKeywords(memberId: string, items: readonly TimelineItem[], keywords: readonly string[], signal: AbortSignal): Promise<string[]> {
		const oldSummaries = items.flatMap(item => item.kind === 'summary' ? [item] : []);
		const verified = new Set(oldSummaries.flatMap(item => item.summary.keywords.map(keyword => keyword.toLowerCase())));
		let missing = keywords.map(keyword => keyword.toLowerCase()).filter(keyword => !verified.has(keyword));
		const check = (text: string) => {
			const lower = text.toLowerCase();
			missing = missing.filter(keyword => !lower.includes(keyword));
			return missing.length === 0;
		};
		const found = () => keywords.filter(keyword => !missing.includes(keyword.toLowerCase()));
		const search = (batch: readonly TimelineItem[]) => {
			for (const item of batch) {
				const text = searchableItemText(item);
				if (text !== undefined && check(text)) return true;
			}
			// 收到的消息查对话消息；自己发的消息按发出它的调用（send_message 或 run_tool_script）找。
			const received = this.messages.getMany(batch.flatMap(item => item.kind === 'message' ? [item.messageId] : []));
			const calls = batch.flatMap(item => item.kind === 'model_output' && item.output.type === 'function_call' ? [item.itemId] : []);
			for (const message of [...received.values(), ...this.messages.sentBy(memberId, calls)]) {
				if (check(searchText(message.external ? externalBody(message.external.meta, message.text) : message.text, message.attachments))) return true;
			}
			return false;
		};
		if (missing.length === 0 || search(items)) return found();
		const oldSummaryIds = oldSummaries.map(item => item.itemId);
		for (let after = 0; ;) {
			await nextTurn();
			signal.throwIfAborted();
			const batch = this.timeline.summarizedBy(memberId, oldSummaryIds, after, ORIGINALS_BATCH);
			if (batch.length === 0 || search(batch)) break;
			after = batch.at(-1)!.itemId;
		}
		return found();
	}

	/** 分段预选时只估算最短说明。最终请求按实际带入的分组写数量和第一条不能处理的位置。 */
	private taskText(memory: string, feedback: string | undefined, range: {
		partial: boolean; included?: number; eligible?: number; boundary?: number; share?: number;
	}): string {
		const t = compactionPrompt;
		const { included, eligible, boundary, partial, share } = range;
		const scope = [
			...included !== undefined && eligible !== undefined ? [t.scope.counts(included, eligible)] : [],
			...feedback ? [feedback] : [],
			...boundary !== undefined ? [t.scope.boundary(boundary)] : [],
			...partial ? [t.scope.leftOut] : [],
			...share !== undefined ? [t.scope.summaryShare(percent(share))] : [],
		];
		return [t.taskHead, ...scope, '', t.operations, '', t.principles, '', memory, '', t.output].join('\n');
	}
}

/**
 * 按编号分组，标出不能处理的最近的内容。没有编号的回复跟着前面最近的编号，最前面没有编号的跟着第一个编号。
 * 最近的内容是没看过的内容，加上它前面按组往前累计到 recentTokens 的内容，跨过线的那一组整组算进去，
 * 所以最近看过的一组总在里面。没看过的是：最后一次完成的回复请求（lastRequestId）调用了工具时，这次的调用和结果
 * （之后还没有请求看到结果），以及 seenThrough 以后收到的内容。它们排在最后：碰到第一组没看过的，后面的都没看过。
 */
function groupUnits<T extends IUnitShape>(units: readonly T[], seenThrough: number, lastRequestId: number, recentTokens: number): IGroup<T>[] {
	const unseen = (unit: IUnitShape) => (unit.kind === 'request' && unit.requestId === lastRequestId && unit.number !== null)
		|| ((unit.kind === 'incoming' || unit.kind === 'omission') && (unit.throughItemId ?? unit.itemIds[0]!) > seenThrough);
	const groups: IGroup<T>[] = [];
	let leading: T[] = [];
	let closed = false;
	for (const unit of units) {
		closed ||= unseen(unit);
		if (unit.number !== null) {
			groups.push({ number: unit.number, units: [...leading, unit], protected: closed });
			leading = [];
		} else if (groups.length > 0) {
			const last = groups.at(-1)!;
			last.units.push(unit);
			last.protected ||= closed;
		} else {
			leading.push(unit);
		}
	}
	const first = groups.findIndex(group => group.protected);
	let total = 0;
	for (let index = (first === -1 ? groups.length : first) - 1; index >= 0; index--) {
		groups[index]!.protected = true;
		total += tokensOf(groups[index]!);
		if (total >= recentTokens) break;
	}
	return groups;
}

/** 只改临时字符串。失败原因标明位置，不把记忆全文或操作中的文字带进问题记录。 */
function simulateMemory(text: string, edits: readonly (MemoryOperation | undefined)[]) {
	const pr = compactionPrompt.problems;
	const problems: string[] = [];
	for (const [index, edit] of edits.entries()) {
		const label = pr.memoryPosition(index + 1);
		if (!edit) {
			problems.push(pr.operationFailed(label, pr.invalidEdit));
			continue;
		}
		try {
			const next = applyMemoryOperation(text, edit);
			if (next.length > MEMORY_HARD_LIMIT) problems.push(pr.memoryTooLong(label, next.length, MEMORY_HARD_LIMIT));
			else text = next;
		} catch (error) {
			const reason = errorMessage(error).split('\n')[0]!.replace(MEMORY_UPDATE_FAILED, '').replace(LATEST_MEMORY, '').trim();
			problems.push(pr.operationFailed(label, reason));
		}
	}
	return { text, problems };
}

type NumberProblem = 'notExist' | 'notProcessable' | 'duplicated';
type OperationProblem = 'invalidOps' | 'idsNeedNumbers' | 'emptySummary';

/** 同类编号按首次出现顺序去重。分类总数用于校验，展示条数不影响重问和错误计数。 */
class ContextProblems {
	readonly general: string[] = [];
	private readonly numbers = new Map<NumberProblem, Set<number>>();
	private readonly counts = new Map<OperationProblem, number>();

	count(kind: OperationProblem): void {
		this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
	}

	number(kind: NumberProblem, id: number): void {
		let ids = this.numbers.get(kind);
		if (!ids) {
			ids = new Set();
			this.numbers.set(kind, ids);
		}
		ids.add(id);
	}

	result(memoryProblems: string[], conclusion?: string) {
		const pr = compactionPrompt.problems;
		const general = conclusion ? [conclusion, ...this.general] : this.general;
		const counted = [...this.counts].map(([kind, count]) => pr[kind](count));
		const numbered = [...this.numbers].map(([kind, ids]) => {
			const examples: number[] = [];
			for (const id of ids) {
				examples.push(id);
				if (examples.length === MAX_NUMBER_EXAMPLES) break;
			}
			return { label: pr[kind](ids.size), count: ids.size, examples };
		});
		const problemLines = (limit: number) => [
			...general, ...counted,
			...numbered.map(({ label, count, examples }) => {
				const shown = examples.slice(0, limit);
				return shown.length ? label + pr.numberList(shown.join(pr.listSeparator), count - shown.length) : label;
			}),
			...memoryProblems,
		];
		const problems = problemLines(MAX_NUMBER_EXAMPLES);
		let contextCount = this.general.length;
		for (const count of this.counts.values()) contextCount += count;
		for (const ids of this.numbers.values()) contextCount += ids.size;
		const total = contextCount + memoryProblems.length;
		return {
			problems, contextInvalid: contextCount > 0, memorySkipped: memoryProblems.length > 0,
			...(numbered.length ? { problemLines } : {}),
			...(total !== problems.length ? { problemCount: total } : {}),
			omitReplay: contextCount > MAX_REPLAY_PROBLEMS,
		};
	}
}

function hasImages(unit: ContextUnit): boolean {
	if (unit.kind === 'request') return unit.items.some(item => item.kind === 'tool_result' && item.result.images?.length);
	if (unit.kind !== 'incoming') return false;
	return unit.input.some(item => 'content' in item && Array.isArray(item.content) && item.content.some(part => part.type === 'input_image'));
}

function validRatio(ratio: unknown): ratio is number {
	return typeof ratio === 'number' && ratio >= CALIBRATION_MIN && ratio <= CALIBRATION_MAX;
}

export function calibrationRatio(real: number | null, estimate: number): number | undefined {
	if (real === null || estimate < CALIBRATION_MIN_ESTIMATE) return undefined;
	const ratio = real / estimate;
	return validRatio(ratio) ? ratio : undefined;
}

/** 同一份输入的校准值和估算值。上游少计思考时，新增说明和回放仍至少按原估算计。 */
function budgetScale(tokens: number, estimate: number): number {
	return Math.max(1, tokens / Math.max(1, estimate));
}

function tokensOf(group: IGroup): number {
	return totalTokens(group.units);
}

/** 这些组里的摘要占上下文长度的比例，超过上限时返回它，没超过时是 undefined。 */
function summaryShare(groups: readonly IGroup[], contextWindow: number): number | undefined {
	const tokens = totalTokens(groups.flatMap(group => group.units.filter(unit => unit.kind === 'summary')));
	const share = tokens / contextWindow;
	return share > SUMMARY_SHARE_LIMIT ? share : undefined;
}

/** 摘要排在它代替的最早那条内容的位置：代替的是摘要或说明时，用它们自己的位置。 */
function anchorOf(unit: ContextUnit): number {
	if (unit.kind === 'summary' || unit.kind === 'omission') return unit.number;
	return unit.items[0]!.contentNumber;
}

/** 一组内容的时间范围，和上下文里写的范围（按现在的时区写下，之后不改）；其中的摘要和说明按它们自己记下的时刻算。 */
function timeRange(units: readonly ContextUnit[]): { startTime: number; endTime: number; rangeText: string } {
	const times = units.flatMap(unit => unit.kind === 'summary' ? [unit.items[0].summary.startTime, unit.items[0].summary.endTime]
		: unit.kind === 'omission' ? [unit.items[0].omission.startTime, unit.items[0].omission.endTime]
			: unit.items.map(item => item.createdAt));
	const startTime = Math.min(...times);
	const endTime = Math.max(...times);
	return { startTime, endTime, rangeText: timeRangeText(startTime, endTime) };
}

/** 比较不取整。只用来决定是否再问，不用来放行普通请求。 */
export function assessReduction({ before, inputTokens, contextWindow }: Pick<IOptimizationRequest, 'before' | 'inputTokens' | 'contextWindow'>, freed: number, remaining: number): ILowReduction | undefined {
	if (before <= 0 || freed >= 0.1 * before || remaining < 0.1 * before) return undefined;
	const after = inputTokens * (before - freed) / before;
	if (after < contextWindow * 0.6) return undefined;
	return { freedPercent: Math.max(1, clampPercent(100 * freed / before)), afterPercent: clampPercent(100 * after / contextWindow) };
}

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, Math.round(value)));
}

/** 这些单元的估算合计（和 estimateTokens 一样，逐项相加）。 */
function totalTokens(units: readonly IUnitShape[]): number {
	let total = 0;
	for (const unit of units) total += unit.tokens.other + unit.tokens.thinking;
	return total;
}

/** 这些单元的估算，分成思考和其余两份（和 estimateSplit 一样）。 */
function splitTokens(units: readonly IUnitShape[]): { other: number; thinking: number } {
	let other = 0;
	let thinking = 0;
	for (const unit of units) {
		other += unit.tokens.other;
		thinking += unit.tokens.thinking;
	}
	return { other, thinking };
}

function percent(share: number): string {
	return `${Math.round(share * 100)}%`;
}

/** 压缩请求里关于记忆的说明。记忆的当前内容和开头的快照一样时只写字数，免得重复。 */
function memoryTask(current: string, snapshot: string): string {
	const t = compactionPrompt.memory;
	const state = !current
		? t.empty
		: current === snapshot
			? t.same(current.length)
			: t.current(current.length, current);
	return [t.heading(MAX_MEMORY_EDITS), t.keep, t.ops, t.limit(MEMORY_LIMIT, MEMORY_HARD_LIMIT), `- ${state}`].join('\n');
}

/** 按各部分的比例把 total 分下去，取整后加起来正好等于 total（余数给小数部分最大的）。 */
export function distribute<K extends string>(parts: Readonly<Record<K, number>>, total: number): Record<K, number> {
	const keys = Object.keys(parts) as K[];
	const sum = keys.reduce((value, key) => value + parts[key], 0);
	const exact = keys.map(key => sum > 0 ? parts[key] * total / sum : 0);
	const result = Object.fromEntries(keys.map((key, index) => [key, Math.floor(exact[index]!)])) as Record<K, number>;
	let remainder = sum > 0 ? total - keys.reduce((value, key) => value + result[key], 0) : 0;
	for (const index of keys.map((_, index) => index).sort((left, right) => (exact[right]! % 1) - (exact[left]! % 1))) {
		if (remainder <= 0) break;
		result[keys[index]!]++;
		remainder--;
	}
	return result;
}

/**
 * 摘要的关键词：去掉空的、过长的和重复的（不区分大小写），最多留前 10 个。缺了或格式不对时没有关键词，不算不合规：
 * 关键词只是查找的辅助。
 */
function readKeywords(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const keywords: string[] = [];
	for (const item of value) {
		const keyword = typeof item === 'string' ? item.trim() : '';
		if (!keyword || keyword.length > MAX_KEYWORD_LENGTH || seen.has(keyword.toLowerCase())) continue;
		seen.add(keyword.toLowerCase());
		keywords.push(keyword);
		if (keywords.length === MAX_KEYWORDS) break;
	}
	return keywords;
}

/** 编号可以写成数字，也可以写成「内容编号 1234」「#1234」这样的文字，取里面的数字。 */
function toNumber(id: unknown): number {
	if (typeof id === 'number') return id;
	const digits = typeof id === 'string' ? /^\D*(\d+)\D*$/.exec(id.trim())?.[1] : undefined;
	return digits === undefined ? NaN : Number(digits);
}

/** 给用户看的思考：每段用摘要，没有摘要时用原文；加密的内容不要。 */
export function reasoningText(output: readonly IModelOutputItem[]): string {
	const texts = (item: IModelOutputItem, key: string) => (Array.isArray(item[key]) ? item[key] as { text?: unknown }[] : [])
		.map(part => typeof part.text === 'string' ? part.text.trim() : '').filter(Boolean);
	return output.filter(item => item.type === 'reasoning').map(item => {
		const summary = texts(item, 'summary');
		return (summary.length > 0 ? summary : texts(item, 'content')).join('\n\n');
	}).filter(Boolean).join('\n\n');
}

/** 输出的文字：压缩方案的原文。 */
export function outputText(output: readonly IModelOutputItem[]): string {
	return output.filter(item => item.type === 'message').map(item => messageText(item['content'])).join('').trim();
}

const IDS = { type: 'array', minItems: 1, items: { type: 'integer' } };

const OUTPUT_FORMAT: Record<string, unknown> = {
	type: 'json_schema',
	name: 'context_optimization',
	strict: true,
	schema: {
		type: 'object', additionalProperties: false, required: ['ops', 'memory'],
		properties: {
			ops: {
				type: 'array',
				minItems: 1,
				items: {
					anyOf: [
						{
							type: 'object', additionalProperties: false, required: ['op', 'ids', 'summary', 'keywords'],
							properties: { op: { type: 'string', enum: ['summarize'] }, ids: IDS, summary: { type: 'string' }, keywords: { type: 'array', minItems: 1, maxItems: MAX_KEYWORDS, items: { type: 'string' } } },
						},
						{
							type: 'object', additionalProperties: false, required: ['op', 'ids'],
							properties: { op: { type: 'string', enum: ['prune'] }, ids: IDS },
						},
					],
				},
			},
			memory: {
				type: 'array',
				maxItems: MAX_MEMORY_EDITS,
				items: {
					anyOf: [
						{
							type: 'object', additionalProperties: false, required: ['op', 'text'],
							properties: { op: { type: 'string', enum: ['memory_add'] }, text: { type: 'string' } },
						},
						{
							type: 'object', additionalProperties: false, required: ['op', 'old_text', 'new_text'],
							properties: { op: { type: 'string', enum: ['memory_replace'] }, old_text: { type: 'string' }, new_text: { type: 'string' } },
						},
					],
				},
			},
		},
	},
};

/**
 * 服务不支持 json_schema 时改用的格式：只保证是 JSON，格式靠任务说明里的 OUTPUT。
 * 有的服务（如 DeepSeek）要求这时提示词里出现「json」，OUTPUT 里有。
 */
export const JSON_OBJECT_FORMAT: Record<string, unknown> = { type: 'json_object' };

/** 模型的标识：供应商 ID 和模型名。和 ContextSnapshots 里的写法一样。 */
function modelKey(model: IModelRef | undefined): string | undefined {
	return model && `${model.provider}/${model.model}`;
}
