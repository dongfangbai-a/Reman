import { invalid } from '../common/errors.ts';
import type { EventHub } from '../common/events.ts';
import type { Database } from '../database/database.ts';
import { MAX_ATTACHMENTS, type Attachments, type IAttachment } from '../messages/attachments.ts';
import { MAX_TEXT_LENGTH } from '../messages/messages.ts';
import type { ICacheDiagnostic, ICacheUsage } from '../models/promptCache.ts';
import type { IModelUsage } from '../models/client.ts';
import { messageText } from '../models/messageContent.ts';
import type { IPlanItem } from '../plans/plans.ts';
import type { IReminderFired } from '../reminders/reminders.ts';
import type { MemoryOperation } from '../members/memory.ts';
import type { IRunIssue } from '../runs/requestDiagnostics.ts';
import type { RunStatus } from '../runs/runs.ts';
import { clockAt, nextTimeNote, timeRangeText, type IClock, type ITimeNote } from './clock.ts';
import type { IContentCounts } from './counts.ts';

export const TOOL_NO_RESULT = `[Result unavailable]
It is unknown whether the tool was executed.`;
const UNREADABLE = '[unreadable history]';

/** 和成员自己有关的群聊变动，作为一条内容进入它的时间线（不唤醒它）。 */
export interface IGroupEvent {
	/**
	 * restored：删除时解散的群聊随创建者恢复了。
	 * watched、unwatched：用户在网页端替成员关注、取消关注了这个群聊（成员自己用工具改的不记，工具结果里已经写了）。
	 */
	readonly type: 'added' | 'removed' | 'dissolved' | 'restored' | 'watched' | 'unwatched';
	readonly groupId: string;
	readonly groupName: string;
	/** 谁做的；用户在网页端做的是 null。 */
	readonly actorMemberId: string | null;
}

/** 模型返回的一个输出项（思考、文字、工具调用），按模型服务给的原样保存，下次请求时原样带回。 */
export interface IModelOutputItem {
	readonly type: string;
	readonly [key: string]: unknown;
}

export { messageText };

export interface ITerminalObservation {
	readonly terminalId: string;
	readonly state: 'running' | 'exited' | 'closed';
}

export interface IToolResult {
	readonly callId: string;
	readonly name: string;
	readonly output: string;
	readonly isError: boolean;
	/** 图片的资源 ID。 */
	readonly images?: readonly string[];
	/** 运行停止时这次调用没做完：before 是还没开始执行，during 是执行到一半。 */
	readonly stopped?: 'before' | 'during';
	readonly terminals?: readonly ITerminalObservation[];
}

/** 后台任务结束：完成、出错、被取消（用户、成员自己，或者成员被删除时），或者运行时退出时中断。 */
export interface ITaskResult {
	readonly terminals?: readonly ITerminalObservation[];
	readonly taskId: string;
	readonly toolName: string;
	readonly status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
	/** 完成、出错时是结果；取消、中断时是到那时为止的输出。 */
	readonly output: string;
	/** 取消、中断时拿到的输出：有（在 output 里）、没有中途输出、运行时被强行结束没存下来。取消、中断时总有，完成、出错时没有。 */
	readonly stoppedOutput?: 'kept' | 'none' | 'lost';
	/** 成员自己取消、等了一会还没结束的：结束后结果另发。 */
	readonly cancelledByMember?: true;
	/**
	 * 这条结果交出来的时候，这个成员名下还在跑的其他后台任务（不含自己）。
	 * 全部列出、不截断：后台任务本来就不该多，真多起来多半是出问题（比如给自己起的定时任务忘了取消），列全了才看得见。
	 */
	readonly remainingTasks?: readonly { readonly taskId: string; readonly toolName: string }[];
	/**
	 * 这条结果交出时成员没在运行，会因为它开始一次运行：这是它自己的最后一次唤醒。
	 * 没有别的后台任务时，说明里要提前告诉它，不然回答完就没人叫得醒它。
	 */
	readonly wokeFromIdle?: true;
	/** 成员被删除时取消的，不是用户取消的。 */
	readonly cancelledOnDelete?: true;
	readonly recoveredOnStartup?: true;
}

/**
 * 终端的变动，都和「成员在等用户交还」有关：released 是用户接管后把终端交还给 AI；declined 是用户不用接管，直接让成员继续；
 * closed、exited 是成员还在等的时候终端被关闭了、里面的程序退出了，等不到交还了。
 */
export interface ITerminalEvent {
	readonly terminalId: string;
	readonly event: 'released' | 'declined' | 'closed' | 'exited';
	/** 开启无人值守时自动拒绝了挂起的请求，并非用户手动拒绝。 */
	readonly unattended?: true;
	/** closed 时：谁关的，user 是用户，否则是成员 ID。 */
	readonly closedBy?: string;
	/** exited 时：退出码。 */
	readonly exitCode?: number;
	/** 这个成员请用户接管时写的要做的事；没请过时是 null。 */
	readonly request: string | null;
	/** 成员在等这个终端：请过用户接管，或者用户操作期间调用过。在等的唤醒；没人在等时记给建终端的成员，不唤醒。closed、exited 只发给在等的。 */
	readonly waiting: boolean;
}

/** 路由投给成员的外部事件：来源、meta 和要投的文字（路由没改写时是事件的正文）。 */
export interface IExternalEventItem {
	readonly source: string;
	readonly meta: Readonly<Record<string, string>>;
	readonly text: string;
}

/** 用户在时间线里直接输入的话。不属于任何对话，进上下文时正文和附件前有「User input:」来源行。 */
export interface IUserInput {
	readonly text: string;
	readonly attachments: readonly IAttachment[];
}

/**
 * 压缩写下的摘要。排在它所覆盖的最早那条内容的位置（anchorContentNumber 是那条内容的成员内编号）。
 * startTime、endTime 是它代替的内容的时间范围，代替的是摘要时按那些摘要的范围算；rangeText 是上下文里写的范围，
 * 压缩时按当时的时区写下，之后不改（见 timeRangeText）。counts 是它代替了哪些内容，给用户看。
 * keywords 是模型从被代替的内容里摘出、运行时核对过确实查得到的关键词，供以后查原文。
 */
export interface ISummary {
	readonly text: string;
	readonly keywords: readonly string[];
	readonly anchorContentNumber: number;
	readonly startTime: number;
	readonly endTime: number;
	readonly rangeText: string;
	readonly counts: IContentCounts;
}

/**
 * 没看过的内容太多时，拿出上下文的一批内容的说明。排在第一条被拿掉的内容的位置（anchorContentNumber），
 * startTime、endTime 是被拿掉的内容的时间范围，rangeText 是上下文里写的范围，拿出上下文时写下，之后不改；count 是条数。
 */
export interface IOmission {
	readonly anchorContentNumber: number;
	readonly throughItemId?: number;
	readonly startTime: number;
	readonly endTime: number;
	readonly rangeText: string;
	readonly count: number;
}

/** 压缩时对记忆的修改，给用户看，不进上下文。length 是改完的字数。 */
interface IMemoryChange {
	readonly operations: readonly MemoryOperation[];
	readonly length: number;
}

/** 压缩时的删除记录：这次删掉了哪些内容，给用户看，不进上下文。被删的内容不记是哪条删除记录删的。 */
interface IPruning {
	readonly counts: IContentCounts;
}

/** 仅记录本次校验做的编号修正，原始模型输出不变。 */
export type NumberCorrection =
	| { readonly kind: 'duplicate' | 'missing'; readonly number: number }
	| { readonly kind: 'covered'; readonly number: number; readonly group: number };

/** 压缩记录里的一次请求：思考的文字（摘要，没有时用原文）、输出的原文（没收到时是 null）、不合规的地方、自动重试过的错误、用量。 */
export interface IOptimizationRequestRecord extends ICacheUsage {
	readonly cacheDiagnostic?: ICacheDiagnostic;
	/** 合规但减少得太少，单列重问原因。error 记录请求本身失败的原因，回退成功时也保留。 */
	readonly retryReason?: string;
	/** 首次方案的重问方式：完整回放、仅反馈问题、仅纠正压缩且禁写记忆。 */
	readonly retryMode?: 'full' | 'feedback_only' | 'context_only';
	/** 记忆校验失败，整组记忆修改不执行。压缩部分仍可采用。 */
	readonly memorySkipped?: boolean;
	/** 通过编号检查时自动消除的冗余或缺号，每次出现各记一条。 */
	readonly numberCorrections?: readonly NumberCorrection[];
	/** 未修正的问题总次数，不含整体诊断。 */
	readonly problemCount?: number;
	readonly error?: string;
	readonly requestId: number;
	readonly automaticRetries?: number;
	readonly status?: RunStatus;
	readonly formatFallbackRequestIds?: readonly number[];
	readonly formatFallbackUsage?: readonly IModelUsage[];
	readonly reasoning: string;
	readonly output: string | null;
	readonly problems: readonly string[];
	readonly retries: readonly string[];
	readonly inputTokens: number | null;
	readonly cachedTokens: number | null;
	readonly outputTokens: number | null;
	readonly reasoningTokens?: number | null;
	readonly outputDurationMs?: number;
	readonly predictedInputTokens?: number | null;
	readonly inputBudgetTokens?: number | null;
	readonly target?: { readonly provider: string; readonly model: string; readonly window: number };
}

export interface ILowReduction {
	readonly freedPercent: number;
	readonly afterPercent: number;
}

/** 最近一轮有效整理的调度依据。blockedThrough 是被拦的那批输入到哪一条为止。 */
export interface ICompactionState {
	readonly failures?: number;
	readonly shortfalls?: number;
	readonly until?: number;
	readonly blocksReplies?: boolean;
	readonly blockedThrough?: number;
	readonly blockedRunId?: number;
	readonly recovered?: boolean;
	readonly ready?: boolean;
}

export interface IContextMeasure {
	readonly estimatedTokens: number;
	readonly budgetTokens?: number;
	readonly basis: 'anchor' | 'record' | 'scaled' | 'estimate';
	readonly window: number;
	readonly provider: string;
	readonly model: string;
}

/**
 * 压缩记录：一次压缩（一轮）的经过，给用户看，不进上下文。时机是运行中请求前、运行结束时、手动、缓存过期前整理；
 * estimate 是整理前后按全部内容的估算，出错、停止时没有 after。
 */
export interface IOptimization {
	readonly estimateVersion?: number;
	readonly contextUsage?: { readonly before: IContextMeasure; readonly after: IContextMeasure | null };
	readonly runId?: number;
	readonly issue?: IRunIssue;
	readonly hasDiagnostics?: boolean;
	/** 采用方案的模型和强度，失败时取最后一次准备的模型，旧记录省略。 */
	readonly compactionModel?: {
		readonly source: 'conversation' | 'global' | 'custom';
		readonly provider: string;
		readonly model: string;
		readonly reasoning: string | null;
	};
	/** 兼容旧客户端，仅旧版记录含对话倍率；新版不再使用该比值。 */
	readonly conversationCalibration?: {
		readonly provider: string;
		readonly model: string;
		readonly throughItemId: number;
		readonly ratio?: number;
		readonly tokens: number;
	};
	/** 实际采用的压缩请求的报告值与对应估算之比，只用于该压缩模型的预算。 */
	readonly compactionRatio?: number;
	/** 成功整理后仍能复用的连续对话单元，与产生依据的普通请求关联。 */
	readonly reuse?: { readonly responseRequestId: number | null; readonly requestId: number; readonly units: number };
	/** 上游要求等待超过上限。null 表示时间超出可显示范围。 */
	readonly retryAfterAt?: number | null;
	/** 上游明确拒绝过长输入时，记下压缩窗口和本轮首请求估算，供下轮缩段。 */
	readonly compactionOverflow?: { readonly window: number; readonly firstEstimate: number };
	readonly schedule?: ICompactionState;
	/** 方案已生效，但连压停止时仍需整理。 */
	readonly stopReason?: string;
	/** 只有多份可选方案时需要指明实际采用哪一份。 */
	readonly appliedRequestId?: number;
	readonly lowReduction?: ILowReduction;
	readonly fallbackReason?: string;
	readonly trigger: 'before_request' | 'after_run' | 'manual' | 'idle';
	readonly status: 'completed' | 'failed' | 'stopped';
	readonly error: string | null;
	readonly startedAt: number;
	readonly endedAt: number;
	readonly estimate: { readonly before: number; readonly after: number | null };
	readonly requests: readonly IOptimizationRequestRecord[];
	/**
	 * 分段压缩：上下文大到一次带不下，压缩请求只带了最早的一段，这时记下这次实际带上来的输入的估算。
	 * 压缩请求报告的实际输入只对应这一份，和 estimate.before（整份上下文的估算）不能相除。
	 * 不分段时不写，旧记录缺少此项时也不推导实报。
	 */
	readonly partialTokens?: number;
}

/**
 * 变动说明：成员能用的工具、技能、运行环境和通讯录变了，或者用户清空了它的计划、取消了它的定时。text 进上下文，brief 是给用户看的一句概括。
 * 运行时给成员的系统提示（如有后台任务在等终端、不必反复读取）也是这一种，brief 见 systemNotice。
 */
export interface INoticePart {
	readonly key: string;
	readonly title: string;
	readonly text: string;
	readonly brief: string;
	readonly value: string;
	/** 通讯录实体在已授权或此前可见的快照中的标签，用于恢复移除通知。 */
	readonly label?: string;
	readonly correction?: boolean;
}

export interface IChangeNotice {
	readonly text: string;
	readonly brief: string;
	readonly parts?: readonly INoticePart[];
}

/**
 * 系统提示：摘要由调用方给（一句话，不靠标点猜）；没给时取第一行。第一行没有换行时整段就是摘要，和原来一样。
 */
export function systemNotice(text: string, brief?: string): IChangeNotice {
	const end = text.indexOf('\n');
	return { text, brief: brief ?? (end < 0 ? text : text.slice(0, end)) };
}

/** 压缩后放回上下文的计划：放回时的事项，原样写成调用参数的 JSON（运行时设计第 5 部分「计划」）。 */
export interface IPlanNote {
	/** 恢复时生成的完整说明，旧数据只有事项。 */
	readonly text?: string;
	readonly items: readonly IPlanItem[];
}

/**
 * visible 进上下文；summarized 被摘要代替；pruned 被删掉；omitted 是没看过的内容太多时拿出了上下文；
 * unreturned 是没有实际产出的一轮，写进来时就定下，不带回上下文，之后不变。
 * 原内容都保留，查历史和时间线视图仍能看到。
 */
export type ContextState = 'visible' | 'summarized' | 'pruned' | 'omitted' | 'unreturned';

/**
 * 在上下文里的位置（运行时设计第 5 部分「上下文里的先后」）：requestId 是排在哪次回复请求那里，reply 是不是这次请求的输出和工具结果。
 * 收到的内容排在第一次看到它的请求前面（reply 是 false），还没被看到时 requestId 是 null，排在最后；
 * 摘要和没放进上下文的内容的说明用它们代替的最早那条内容的位置。
 */
export interface IContextPlace {
	readonly requestId: number | null;
	readonly reply: boolean;
}

/**
 * 这一轮有没有实际产出：工具调用，或者有文字的消息。模型没什么要说时会只给思考和一条空文字，
 * 这样的一轮记在时间线里，但整个不带回：空消息有的服务不接受带回，加密的思考又不能脱离它后面的输出项单独带回。
 */
export function hasVisibleOutput(outputs: readonly IModelOutputItem[]): boolean {
	return outputs.some(output => output.type === 'function_call' || (output.type === 'message' && messageText(output['content']).trim() !== ''));
}

interface IItemBase {
	readonly itemId: number;
	/** 成员内的内容编号，从 1 开始；上下文里的编号和压缩方案用它。 */
	readonly contentNumber: number;
	readonly wakes: boolean;
	readonly contextState: ContextState;
	readonly summaryItemId: number | null;
	readonly createdAt: number;
	/** 收到的内容带的时间：收到时判断要不要带，写下就不改（运行时设计第 5 部分「时间」）。别的内容不带。 */
	readonly time?: ITimeNote;
}

export type TimelineItem =
	| IItemBase & { readonly kind: 'message'; readonly messageId: number }
	| IItemBase & { readonly kind: 'group_event'; readonly event: IGroupEvent }
	| IItemBase & { readonly kind: 'model_output'; readonly requestId: number; readonly runId: number; readonly output: IModelOutputItem }
	| IItemBase & { readonly kind: 'tool_result'; readonly requestId: number; readonly runId: number; readonly result: IToolResult }
	| IItemBase & { readonly kind: 'task_result'; readonly task: ITaskResult }
	| IItemBase & { readonly kind: 'terminal_event'; readonly event: ITerminalEvent }
	| IItemBase & { readonly kind: 'external_event'; readonly external: IExternalEventItem }
	| IItemBase & { readonly kind: 'user_input'; readonly input: IUserInput }
	| IItemBase & { readonly kind: 'reminder'; readonly reminder: IReminderFired }
	| IItemBase & { readonly kind: 'summary'; readonly summary: ISummary }
	| IItemBase & { readonly kind: 'omission'; readonly omission: IOmission }
	| IItemBase & { readonly kind: 'memory_change'; readonly change: IMemoryChange }
	| IItemBase & { readonly kind: 'pruning'; readonly pruning: IPruning }
	| IItemBase & { readonly kind: 'optimization'; readonly optimization: IOptimization }
	| IItemBase & { readonly kind: 'change_notice'; readonly notice: IChangeNotice }
	| IItemBase & { readonly kind: 'plan'; readonly plan: IPlanNote };

type ItemKind = TimelineItem['kind'];

/** 收到的内容：写进时间线时判断要不要带时间（运行时设计第 5 部分「时间」）。变动说明不算。 */
const ARRIVALS: ReadonlySet<ItemKind> = new Set(['message', 'group_event', 'task_result', 'reminder', 'terminal_event', 'external_event', 'user_input']);

/** 收到的内容：在上下文里排在第一次看到它的请求前面。比 ARRIVALS 多了变动说明和计划说明。 */
const INCOMING_SQL = [...ARRIVALS, 'change_notice', 'plan'].map(kind => `'${kind}'`).join(', ');

interface ITimelineRow {
	readonly item_id: number;
	readonly content_number: number;
	readonly kind: ItemKind;
	readonly message_id: number | null;
	readonly request_id: number | null;
	readonly payload_json: string | null;
	readonly wakes: number;
	readonly context_state: ContextState;
	readonly summary_item_id: number | null;
	readonly seen_request_id: number | null;
	readonly created_at: number;
	readonly time_text: string | null;
	readonly time_at: number | null;
	readonly time_zone: string | null;
	readonly time_full: number | null;
	/** 模型输出和工具结果所属的运行（从 model_requests 查出）。 */
	readonly run_id: number | null;
}

type IPlaceRow = Pick<ITimelineRow, 'request_id' | 'seen_request_id'>;

/** 不进上下文的条目：记忆变动、删除记录、压缩记录，给使用者看的。拼上下文和算用量都不读它们。 */
const NOT_IN_CONTEXT_SQL = "'memory_change', 'pruning', 'optimization'";
/** 压缩时写下的卡片：紧跟在 optimization 记录后面，和记录是一块，翻页时不切开。 */
const COMPACTION_CARD_KINDS: ReadonlySet<string> = new Set(['memory_change', 'summary', 'pruning', 'plan']);

/**
 * 这条能不能按它的种类用（1 能，0 不能），和 toItem 的降级条件一一对应：payload 坏了（非法 JSON、null）或者缺了必填的字段。
 * 坏 payload 先过 json_valid 再取字段，json_type 对不合法或没有的字段返回 NULL，比较结果是 NULL，COALESCE 成 0。
 * 只取形状时用它在 SQL 里判断，省得为了分清降级而把内容读出来。
 */
const USABLE_SQL = `CASE
	WHEN item.kind = 'model_output' THEN COALESCE(json_type(CASE WHEN item.payload_json IS NOT NULL AND json_valid(item.payload_json) THEN item.payload_json END, '$.type') = 'text', 0)
	WHEN item.kind = 'tool_result' THEN COALESCE(
		json_type(CASE WHEN item.payload_json IS NOT NULL AND json_valid(item.payload_json) THEN item.payload_json END, '$.callId') = 'text'
		AND json_type(CASE WHEN item.payload_json IS NOT NULL AND json_valid(item.payload_json) THEN item.payload_json END, '$.name') = 'text'
		AND json_type(CASE WHEN item.payload_json IS NOT NULL AND json_valid(item.payload_json) THEN item.payload_json END, '$.output') = 'text', 0)
	ELSE 1
END`;

/** 在上下文里的条目只取形状时的一行：编号、种类、位置；摘要和说明另带 payload（要取锚点）。 */
export interface IContextShapeRow {
	readonly item_id: number;
	readonly content_number: number;
	readonly kind: ItemKind;
	readonly request_id: number | null;
	readonly seen_request_id: number | null;
	readonly payload_json: string | null;
}

/** 条目在上下文里的位置：输出和工具结果是它所属的请求，收到的内容是第一次看到它的请求。 */
export function placeOf(row: IPlaceRow): IContextPlace {
	return row.request_id !== null ? { requestId: row.request_id, reply: true } : { requestId: row.seen_request_id, reply: false };
}

/** 要写进时间线的一条。 */
interface IEntry {
	readonly kind: ItemKind;
	readonly messageId?: number;
	readonly requestId?: number;
	readonly payload?: object;
	readonly wakes?: boolean;
	readonly contextState?: ContextState;
}

/** 查时间线条目，带上所属运行。 */
const SELECT_ITEM = 'SELECT item.*, request.run_id FROM timeline_items item LEFT JOIN model_requests request ON request.request_id = item.request_id';

/** 每个 AI 成员一条时间线，按先后排列它经历的一切。真人不运行模型，没有时间线。 */
export class Timeline {
	private readonly db: Database;
	private readonly events: EventHub;
	private readonly attachments: Attachments;
	private readonly now: () => number;

	constructor(db: Database, events: EventHub, attachments: Attachments, now: () => number = Date.now) {
		this.db = db;
		this.events = events;
		this.attachments = attachments;
		this.now = now;
	}

	/** 把收到的消息记进成员时间线；真人直接跳过。 */
	appendMessage(memberId: string, messageId: number, wakes: boolean): void {
		if (!this.isAi(memberId)) return;
		this.append(memberId, [{ kind: 'message', messageId, wakes }]);
	}

	appendGroupEvent(memberId: string, event: IGroupEvent): void {
		if (!this.isAi(memberId)) return;
		this.append(memberId, [{ kind: 'group_event', payload: event }]);
	}

	/** 一次请求的全部输出，返回各自的条目 ID，顺序和 outputs 一样。没有实际产出的一轮记成 unreturned，不带回上下文。 */
	appendModelOutputs(memberId: string, requestId: number, outputs: readonly IModelOutputItem[]): number[] {
		const contextState = hasVisibleOutput(outputs) ? 'visible' : 'unreturned';
		return outputs.length > 0 ? this.append(memberId, outputs.map(output => ({ kind: 'model_output', requestId, payload: output, contextState }))) : [];
	}

	appendToolResult(memberId: string, requestId: number, result: IToolResult): void {
		this.append(memberId, [{ kind: 'tool_result', requestId, payload: result }]);
	}

	/**
	 * 一次模型请求里的每个工具调用都要有结果。正常执行时结果由工具自己写；运行被中止、内部出错，
	 * 或者进程被强杀时，这里给还没有结果的调用补一条「无结果」，保证调用和结果一一对应。
	 */
	ensureToolResults(memberId: string, requestId: number): void {
		const items = this.forRequest(memberId, requestId);
		const calls = new Map<string, string>();
		const results = new Map<string, number>();
		for (const item of items) {
			if (item.kind === 'model_output' && item.output.type === 'function_call') {
				const callId = item.output['call_id'];
				if (typeof callId === 'string') calls.set(callId, typeof item.output['name'] === 'string' ? item.output['name'] : 'unknown');
			} else if (item.kind === 'tool_result') {
				results.set(item.result.callId, (results.get(item.result.callId) ?? 0) + 1);
			}
		}
		for (const [callId, name] of calls) {
			if ((results.get(callId) ?? 0) === 0) {
				this.appendToolResult(memberId, requestId, {
					callId, name, output: TOOL_NO_RESULT, isError: true, stopped: 'during',
				});
			}
		}
	}

	/** 启动或退出前：把没看过的工具调用里还没有结果的补上。 */
	repairUnseenToolResults(): void {
		// 按成员查没看过的部分，走 (member_id, item_id) 索引；不要在整个时间线上扫历史。
		const states = this.db.all<{ member_id: string; seen_through_item_id: number }>(
			'SELECT member_id, seen_through_item_id FROM member_states',
		);
		for (const state of states) {
			const rows = this.db.all<{ request_id: number }>(`
				SELECT DISTINCT request_id FROM timeline_items
				WHERE member_id = ? AND item_id > ? AND kind = 'model_output'
					AND context_state = 'visible' AND request_id IS NOT NULL
					AND json_extract(payload_json, '$.type') = 'function_call'
			`, state.member_id, state.seen_through_item_id);
			for (const row of rows) this.ensureToolResults(state.member_id, row.request_id);
		}
	}

	/**
	 * 这一轮工具调用的结果是否已经一一对应。对应时把最后一条工具结果标成会唤醒，
	 * 让重启后的调度器接着处理它；不对应时不标。重复、缺失、多出来的结果都不算完成。
	 */
	wakeToolRoundIfComplete(memberId: string, requestId: number): boolean {
		const items = this.forRequest(memberId, requestId);
		const calls = new Set<string>();
		const results = new Map<string, number>();
		let lastResultItemId: number | undefined;
		for (const item of items) {
			if (item.contextState !== 'visible') continue;
			if (item.kind === 'model_output' && item.output.type === 'function_call') {
				const callId = item.output['call_id'];
				if (typeof callId === 'string') calls.add(callId);
			} else if (item.kind === 'tool_result') {
				results.set(item.result.callId, (results.get(item.result.callId) ?? 0) + 1);
				lastResultItemId = item.itemId;
			}
		}
		if (calls.size === 0 || lastResultItemId === undefined) return false;
		for (const callId of calls) if (results.get(callId) !== 1) return false;
		if (results.size !== calls.size) return false;
		this.db.run('UPDATE timeline_items SET wakes = 1 WHERE item_id = ?', lastResultItemId);
		return true;
	}

	/** 启动时：把没看过、结果已经收齐的工具轮次标成会唤醒。 */
	wakeCompleteToolRounds(): void {
		const states = this.db.all<{ member_id: string; seen_through_item_id: number }>(
			'SELECT member_id, seen_through_item_id FROM member_states',
		);
		for (const state of states) {
			const rows = this.db.all<{ request_id: number }>(`
				SELECT DISTINCT request_id FROM timeline_items
				WHERE member_id = ? AND item_id > ? AND kind = 'tool_result' AND wakes = 0
					AND context_state = 'visible' AND request_id IS NOT NULL
			`, state.member_id, state.seen_through_item_id);
			for (const row of rows) this.wakeToolRoundIfComplete(state.member_id, row.request_id);
		}
	}

	appendTaskResult(memberId: string, task: ITaskResult, wakes: boolean): void {
		this.append(memberId, [{ kind: 'task_result', payload: task, wakes }]);
	}

	/** 原回复成功结束后，补记的后台任务结果可以唤醒下一轮。 */
	wakeRecoveredTasks(memberId: string): void {
		const rows = this.db.all<{ item_id: number }>(`UPDATE timeline_items SET wakes = 1
			WHERE member_id = ? AND kind = 'task_result' AND context_state = 'visible' AND wakes = 0
			AND item_id > (SELECT seen_through_item_id FROM member_states WHERE member_id = ?)
			AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.recoveredOnStartup') = 1
			RETURNING item_id`, memberId, memberId);
		if (rows.length) this.events.emit({ type: 'timeline.updated', memberId, itemIds: rows.map(row => row.item_id) });
	}

	/** 定时到了：唤醒成员。 */
	appendReminder(memberId: string, fired: IReminderFired): void {
		this.append(memberId, [{ kind: 'reminder', payload: fired, wakes: true }]);
	}

	appendTerminalEvent(memberId: string, event: ITerminalEvent): void {
		this.append(memberId, [{ kind: 'terminal_event', payload: event, wakes: event.waiting }]);
	}

	/** 外部事件。成员由调用方检查。 */
	appendExternalEvent(memberId: string, event: IExternalEventItem, wakes: boolean): void {
		this.append(memberId, [{ kind: 'external_event', payload: event, wakes }]);
	}

	/** 用户直接输入，会唤醒成员。附件先上传拿到 ID。成员由调用方检查。 */
	appendUserInput(memberId: string, input: { readonly text: string; readonly attachmentIds?: readonly string[] }): TimelineItem {
		const attachmentIds = input.attachmentIds ?? [];
		if (typeof input.text !== 'string') throw invalid('内容必须是文字');
		if (!input.text.trim() && attachmentIds.length === 0) throw invalid('内容不能为空');
		if (input.text.length > MAX_TEXT_LENGTH) throw invalid(`内容过长，最多 ${MAX_TEXT_LENGTH} 个字符`);
		if (attachmentIds.length > MAX_ATTACHMENTS) throw invalid(`一次最多 ${MAX_ATTACHMENTS} 个附件`);
		for (const attachmentId of attachmentIds) this.attachments.require(attachmentId);
		const payload = attachmentIds.length > 0 ? { text: input.text, attachments: attachmentIds } : { text: input.text };
		const itemId = this.append(memberId, [{ kind: 'user_input', payload, wakes: true }])[0]!;
		return this.get(memberId, itemId)!;
	}

	/** 成员时间线里的一条内容；没有时是 undefined。 */
	get(memberId: string, itemId: number): TimelineItem | undefined {
		const row = this.db.get<ITimelineRow>(`${SELECT_ITEM} WHERE item.item_id = ? AND item.member_id = ?`, itemId, memberId);
		return row && this.toItem(row);
	}

	/** 成员时间线里的几条内容，按 ID 放在 Map 里，没有的不在里面。一次查询，不一条一条查。 */
	getMany(memberId: string, itemIds: readonly number[]): Map<number, TimelineItem> {
		if (itemIds.length === 0) return new Map();
		const rows = this.db.all<ITimelineRow>(`${SELECT_ITEM} WHERE item.member_id = ? AND item.item_id IN (SELECT value FROM json_each(?))`, memberId, JSON.stringify(itemIds));
		return new Map(rows.map(row => [row.item_id, this.toItem(row)]));
	}

	appendSummary(memberId: string, summary: ISummary): number {
		return this.append(memberId, [{ kind: 'summary', payload: summary }])[0]!;
	}

	/** 把没看过的一批内容拿出上下文，在第一条的位置放一条说明。返回说明的 itemId。 */
	omit(memberId: string, items: readonly TimelineItem[]): number {
		const first = items[0]!;
		// 说明和摘要一样，锚在它代替的最早一条原始内容上；如果这一批里已经有摘要/说明，沿用它们的锚点。
		const anchorContentNumber = first.kind === 'summary' ? first.summary.anchorContentNumber
			: first.kind === 'omission' ? first.omission.anchorContentNumber : first.contentNumber;
		const startTime = first.createdAt;
		const endTime = items.at(-1)!.createdAt;
		const omission: IOmission = { anchorContentNumber, throughItemId: items.at(-1)!.itemId, startTime, endTime, rangeText: timeRangeText(startTime, endTime), count: items.length };
		const itemId = this.append(memberId, [{ kind: 'omission', payload: omission }])[0]!;
		this.setContextState(memberId, items.map(item => item.itemId), 'omitted', null);
		return itemId;
	}

	appendMemoryChange(memberId: string, change: IMemoryChange): void {
		this.append(memberId, [{ kind: 'memory_change', payload: change }]);
	}

	appendPruning(memberId: string, pruning: IPruning): void {
		this.append(memberId, [{ kind: 'pruning', payload: pruning }]);
	}

	/** 压缩记录，排在这次压缩的结果前面。返回 itemId：结果写完后整理后的估算才知道，在同一个事务里用 updateOptimization 补上。 */
	appendOptimization(memberId: string, optimization: IOptimization): number {
		return this.append(memberId, [{ kind: 'optimization', payload: optimization }])[0]!;
	}

	updateOptimization(memberId: string, itemId: number, optimization: IOptimization): void {
		this.db.run(`UPDATE timeline_items SET payload_json = ? WHERE item_id = ? AND member_id = ? AND kind = 'optimization'`, JSON.stringify(optimization), itemId, memberId);
	}

	/** 变动说明：请求前比较出来的，或者用户清空了计划、取消了定时时写的，不唤醒。运行时给成员的系统提示也用它。 */
	appendChangeNotice(memberId: string, notice: IChangeNotice): number {
		return this.append(memberId, [{ kind: 'change_notice', payload: notice }])[0]!;
	}

	/** 计划说明：压缩后放回的计划，不唤醒。返回 itemId。 */
	appendPlan(memberId: string, items: readonly IPlanItem[], text?: string): number {
		const plan: IPlanNote = { items, text };
		return this.append(memberId, [{ kind: 'plan', payload: plan }])[0]!;
	}

	/** 这些内容改为被摘要代替、被删掉或拿出上下文。 */
	setContextState(memberId: string, itemIds: readonly number[], state: Exclude<ContextState, 'visible' | 'unreturned'>, summaryItemId: number | null): void {
		if (itemIds.length === 0) return;
		// 一次压缩可能改几千条，用一条语句改完。
		this.db.run(
			'UPDATE timeline_items SET context_state = ?, summary_item_id = ? WHERE member_id = ? AND item_id IN (SELECT value FROM json_each(?))',
			state, summaryItemId, memberId, JSON.stringify(itemIds),
		);
		this.events.emit({ type: 'timeline.updated', memberId, itemIds });
	}

	/**
	 * 旧摘要被新摘要代替：它们代替的内容改为直接指向新摘要，任何内容到当前的摘要都只有一跳。
	 * 被代替的摘要不再进上下文，查历史也不查摘要，留着中间这一跳没有用。状态不变，不推送。
	 */
	repointSummarized(memberId: string, oldSummaryIds: readonly number[], summaryItemId: number): void {
		if (oldSummaryIds.length === 0) return;
		this.db.run(
			'UPDATE timeline_items SET summary_item_id = ? WHERE member_id = ? AND summary_item_id IN (SELECT value FROM json_each(?))',
			summaryItemId, memberId, JSON.stringify(oldSummaryIds),
		);
	}

	/** 旧摘要被删掉：它们代替的内容也改为已删除，不再指向摘要，这时已经没有摘要代表它们了。 */
	pruneSummarized(memberId: string, oldSummaryIds: readonly number[]): void {
		if (oldSummaryIds.length === 0) return;
		const itemIds = this.db.all<{ item_id: number }>(
			`UPDATE timeline_items SET context_state = 'pruned', summary_item_id = NULL WHERE member_id = ? AND summary_item_id IN (SELECT value FROM json_each(?)) RETURNING item_id`,
			memberId, JSON.stringify(oldSummaryIds),
		).map(row => row.item_id);
		if (itemIds.length > 0) this.events.emit({ type: 'timeline.updated', memberId, itemIds });
	}

	/** 被这些摘要代替的内容，按先后，从 afterItemId 之后取 limit 条。 */
	summarizedBy(memberId: string, summaryIds: readonly number[], afterItemId: number, limit: number): TimelineItem[] {
		if (summaryIds.length === 0) return [];
		return this.db.all<ITimelineRow>(
			`${SELECT_ITEM} WHERE item.summary_item_id IN (SELECT value FROM json_each(?)) AND item.member_id = ? AND item.item_id > ? ORDER BY item.item_id LIMIT ?`,
			JSON.stringify(summaryIds), memberId, afterItemId, limit,
		).map(row => this.toItem(row));
	}

	/**
	 * 按先后返回一段：给了 beforeItemId 时取它之前最近的一段，否则从 afterItemId 之后往后取。
	 * 一次压缩写成一块（optimization 记录紧跟它的卡片：记忆修改、摘要、删除、放回的计划），页的边界落在块中间时
	 * 把整块补齐，记录和卡片不分在两页（不然卡片先单独显示，翻到下一页又并进记录里，看着突然变样）。
	 */
	list(memberId: string, options: { readonly afterItemId?: number; readonly beforeItemId?: number; readonly limit?: number } = {}): TimelineItem[] {
		const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
		if (options.beforeItemId !== undefined) {
			const items = this.db.all<ITimelineRow>(
				`${SELECT_ITEM} WHERE item.member_id = ? AND item.item_id < ? ORDER BY item.item_id DESC LIMIT ?`, memberId, options.beforeItemId, limit,
			).reverse().map(row => this.toItem(row));
			return this.withCompactionStart(memberId, items);
		}
		const items = this.db.all<ITimelineRow>(
			`${SELECT_ITEM} WHERE item.member_id = ? AND item.item_id > ? ORDER BY item.item_id LIMIT ?`, memberId, options.afterItemId ?? 0, limit,
		).map(row => this.toItem(row));
		return this.withCompactionEnd(memberId, items);
	}

	/** 页首落在一次压缩的卡片中间时，往前补齐到这次压缩的记录；往前找不到记录（不是压缩块）时原样返回。 */
	private withCompactionStart(memberId: string, items: TimelineItem[]): TimelineItem[] {
		const first = items[0];
		if (!first || !COMPACTION_CARD_KINDS.has(first.kind)) return items;
		const extra: TimelineItem[] = [];
		for (let before = first.itemId; ;) {
			const rows = this.db.all<ITimelineRow>(
				`${SELECT_ITEM} WHERE item.member_id = ? AND item.item_id < ? ORDER BY item.item_id DESC LIMIT 100`, memberId, before,
			);
			if (rows.length === 0) return items;
			for (const row of rows) {
				const item = this.toItem(row);
				if (item.kind === 'optimization') return [item, ...extra.reverse(), ...items];
				if (!COMPACTION_CARD_KINDS.has(item.kind)) return items;
				extra.push(item);
			}
			before = rows[rows.length - 1]!.item_id;
		}
	}

	/** 页尾落在一次压缩的中间时，往后补齐到这块的末尾（最后一张卡片之后）。 */
	private withCompactionEnd(memberId: string, items: TimelineItem[]): TimelineItem[] {
		const last = items.at(-1);
		if (!last || (last.kind !== 'optimization' && !COMPACTION_CARD_KINDS.has(last.kind))) return items;
		const extra: TimelineItem[] = [];
		for (let after = last.itemId; ;) {
			const rows = this.db.all<ITimelineRow>(
				`${SELECT_ITEM} WHERE item.member_id = ? AND item.item_id > ? ORDER BY item.item_id LIMIT 100`, memberId, after,
			);
			for (const row of rows) {
				const item = this.toItem(row);
				if (!COMPACTION_CARD_KINDS.has(item.kind)) return [...items, ...extra];
				extra.push(item);
			}
			if (rows.length === 0) return [...items, ...extra];
			after = rows[rows.length - 1]!.item_id;
		}
	}

	/**
	 * 在上下文里的条目，按写进来的先后，带着在上下文里的位置：只读编号、种类和位置，摘要、说明另带 payload 取锚点，不读其余内容。
	 * 耗时和时间线多长无关。算上下文用量时用：每个单元的估算另有缓存（见 ContextBuilder.unitInfos），不必每次读全部内容。
	 */
	inContextShape(memberId: string, through?: number): IContextShapeRow[] {
		return this.contextRows<IContextShapeRow>(`
			SELECT item.item_id, item.content_number, item.kind, item.request_id, item.seen_request_id,
				CASE WHEN item.kind IN ('summary', 'omission') THEN item.payload_json END AS payload_json
			FROM timeline_items item`, memberId, through);
	}

	/** 只取当前可见的结构化记忆说明；历史原文不随模型回放的投影改变。 */
	visibleMemoryNotices(memberId: string): Extract<TimelineItem, { kind: 'change_notice' }>[] {
		const rows = this.db.all<ITimelineRow>(`${SELECT_ITEM}
			WHERE item.member_id = ? AND item.context_state = 'visible' AND item.kind = 'change_notice'
			AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(item.payload_json) THEN
				CASE WHEN json_type(item.payload_json, '$.parts') = 'array' THEN json_extract(item.payload_json, '$.parts') END END) AS part
				WHERE CASE WHEN part.type = 'object' THEN json_extract(part.value, '$.key') END = 'memory')
			ORDER BY item.item_id`, memberId);
		return rows.map(row => this.toItem(row)).filter(item => item.kind === 'change_notice');
	}

	/** 完整组装一次取到位置和正文。原始行只用来排位置，解析后的条目直接用于分组和回放。 */
	inContext(memberId: string, through?: number): { rows: readonly IContextShapeRow[]; items: ReadonlyMap<number, TimelineItem> } {
		const rows = this.contextRows<ITimelineRow>(SELECT_ITEM, memberId, through);
		const items = new Map<number, TimelineItem>();
		for (const row of rows) items.set(row.item_id, this.toItem(row));
		return { rows, items };
	}

	/** 轻量查询和完整读取共用可见范围；领取边界之后只带替代旧内容的摘要、说明和需要注入的变动通知。 */
	private contextRows<T extends IContextShapeRow>(select: string, memberId: string, through?: number): T[] {
		return this.db.all<T>(`${select}
			WHERE item.member_id = ? AND item.context_state = 'visible' AND item.kind NOT IN (${NOT_IN_CONTEXT_SQL})
			${through === undefined ? '' : `AND (item.item_id <= ?
				OR (item.kind IN ('summary', 'omission') AND json_valid(item.payload_json) AND EXISTS (
					SELECT 1 FROM timeline_items anchor WHERE anchor.member_id = item.member_id
					AND anchor.content_number = json_extract(item.payload_json, '$.anchorContentNumber') AND anchor.item_id <= ?))
				OR (item.kind = 'change_notice' AND json_valid(item.payload_json) AND json_type(item.payload_json, '$.parts') = 'array'))`}
			ORDER BY item.item_id
		`, memberId, ...(through === undefined ? [] : [through, through]));
	}

	/**
	 * 这些条目能不能按它们的种类用：model_output 要有文字类型的 type，tool_result 要有文字类型的 callId、name、output。
	 * 不满足时读出来会降级成一条「不可读」的变动说明（见 toItem），那时它不再是请求单元的一部分，而是收到的内容。
	 * 要解析 payload，比只读形状贵得多（实测一个成员上下文里 5.8 MB，5 毫秒）：只查调用方还没认过的条目，结果由调用方记下来。
	 */
	usableKinds(memberId: string, itemIds: readonly number[]): Map<number, boolean> {
		if (itemIds.length === 0) return new Map();
		const rows = this.db.all<{ item_id: number; usable: number }>(`
			SELECT item.item_id, ${USABLE_SQL} AS usable
			FROM timeline_items item
			WHERE item.member_id = ? AND item.item_id IN (SELECT value FROM json_each(?))
		`, memberId, JSON.stringify(itemIds));
		return new Map(rows.map(row => [row.item_id, row.usable === 1]));
	}

	/**
	 * 这几个编号的条目在上下文里的位置，按编号给出：摘要和说明按它们代替的最早那条内容排，那条找不到时排在最后。
	 * 一次查完：拼上下文时摘要和说明各有几条，逐条查会多出同样多条查询。
	 */
	placeOfNumbers(memberId: string, contentNumbers: readonly number[]): Map<number, IContextPlace> {
		const places = new Map<number, IContextPlace>();
		if (contentNumbers.length === 0) return places;
		const unique = [...new Set(contentNumbers)];
		const rows = this.db.all<IPlaceRow & { content_number: number }>(`
			SELECT content_number, request_id, seen_request_id FROM timeline_items
			WHERE member_id = ? AND content_number IN (SELECT value FROM json_each(?))
		`, memberId, JSON.stringify(unique));
		for (const row of rows) places.set(row.content_number, placeOf(row));
		for (const number of unique) if (!places.has(number)) places.set(number, { requestId: null, reply: false });
		return places;
	}

	/**
	 * 一次回复请求发出时，它看到的收到的内容里还没有位置的，记上这次请求：在上下文里排在这次请求前面。
	 * 条件里有 timeline_items_unplaced_idx 的条件，只扫还没有位置的。
	 */
	markRequested(memberId: string, requestId: number, throughItemId: number, includedItems: readonly number[] = []): void {
		this.db.run(
			`UPDATE timeline_items SET seen_request_id = ? WHERE member_id = ? AND item_id <= ? AND seen_request_id IS NULL AND request_id IS NULL AND kind IN (${INCOMING_SQL})`,
			requestId, memberId, throughItemId,
		);
		if (includedItems.length) this.db.run(`UPDATE timeline_items SET seen_request_id = ? WHERE member_id = ? AND seen_request_id IS NULL
			AND request_id IS NULL AND item_id IN (SELECT value FROM json_each(?))`, requestId, memberId, JSON.stringify(includedItems));
	}

	/** 按先后取 afterItemId 之后的最多 limit 条：查历史分批扫整条时间线，每批读的行数有上限。 */
	batch(memberId: string, afterItemId: number, limit: number): TimelineItem[] {
		return this.db.all<ITimelineRow>(`${SELECT_ITEM} WHERE item.member_id = ? AND item.item_id > ? ORDER BY item.item_id LIMIT ?`, memberId, afterItemId, limit).map(row => this.toItem(row));
	}

	/** 整条时间线。 */
	all(memberId: string): TimelineItem[] {
		return this.db.all<ITimelineRow>(`${SELECT_ITEM} WHERE item.member_id = ? ORDER BY item.item_id`, memberId).map(row => this.toItem(row));
	}

	/** 一次模型请求的输出和工具结果，按先后。 */
	forRequest(memberId: string, requestId: number): TimelineItem[] {
		return this.db.all<ITimelineRow>(`${SELECT_ITEM} WHERE item.member_id = ? AND item.request_id = ? ORDER BY item.item_id`, memberId, requestId).map(row => this.toItem(row));
	}

	nextContentNumber(memberId: string): number {
		return (this.db.get<{ number: number }>('SELECT MAX(content_number) AS number FROM timeline_items WHERE member_id = ?', memberId)?.number ?? 0) + 1;
	}

	/** 只检查模型仍能看到的终端结果与生命周期事件。 */
	terminalObservation(memberId: string, terminalId: string, state?: ITerminalObservation['state']): { itemId: number; state: ITerminalObservation['state'] } | undefined {
		return this.db.get(`SELECT item_id AS itemId, state FROM (
			SELECT item.item_id, CASE
				WHEN item.kind = 'terminal_event' AND json_extract(item.payload_json, '$.event') IN ('exited', 'closed')
					THEN json_extract(item.payload_json, '$.event')
				WHEN item.kind IN ('tool_result', 'task_result') THEN json_extract(terminal.value, '$.state') END AS state
			FROM timeline_items AS item
			LEFT JOIN json_each(CASE WHEN json_valid(item.payload_json) THEN item.payload_json ELSE '{}' END, '$.terminals') AS terminal
			WHERE item.member_id = ? AND item.context_state = 'visible' AND json_valid(item.payload_json)
				AND ((item.kind = 'terminal_event' AND json_extract(item.payload_json, '$.terminalId') = ?)
					OR (item.kind IN ('tool_result', 'task_result') AND json_extract(terminal.value, '$.terminalId') = ?))
		) WHERE state IN ('running', 'exited', 'closed') AND (? IS NULL OR state = ?) ORDER BY itemId DESC LIMIT 1`, memberId, terminalId, terminalId, state ?? null, state ?? null);
	}

	latestItemId(memberId: string): number {
		return this.db.get<{ id: number | null }>('SELECT MAX(item_id) AS id FROM timeline_items WHERE member_id = ?', memberId)?.id ?? 0;
	}

	/** 模型已经看到哪一条为止。只会往后移。 */
	markSeen(memberId: string, throughItemId: number): void {
		this.db.run(`UPDATE member_states SET seen_through_item_id = ?, wake_consumed_through_item_id = MAX(wake_consumed_through_item_id, ?)
			WHERE member_id = ? AND seen_through_item_id < ?`, throughItemId, throughItemId, memberId, throughItemId);
	}

	/** 模型还没看过的内容里，有没有会唤醒成员的。 */
	hasPendingWake(memberId: string, after = 0): boolean {
		return this.db.get(`
			SELECT 1 FROM timeline_items item
			JOIN member_states state ON state.member_id = item.member_id
			WHERE item.member_id = ? AND item.wakes = 1 AND item.item_id > MAX(state.seen_through_item_id, ?)
			LIMIT 1
		`, memberId, after) !== undefined;
	}

	/** 只调度尚未领取的唤醒。工具结果按原请求阶段续读。 */
	hasUnconsumedWake(memberId: string): boolean {
		return !!this.db.get(`SELECT 1 FROM timeline_items item JOIN member_states state ON state.member_id = item.member_id
			WHERE item.member_id = ? AND item.wakes = 1 AND item.kind <> 'tool_result'
			AND item.item_id > MAX(state.wake_consumed_through_item_id, state.seen_through_item_id) LIMIT 1`, memberId);
	}

	/** 冷却期间积压的唤醒。排除过期后才新到的内容和整理本身的记录。 */
	hasWakeBefore(memberId: string, until: number, after: number): boolean {
		return this.db.get(`
			SELECT 1 FROM timeline_items item JOIN member_states state ON state.member_id = item.member_id
			WHERE item.member_id = ? AND item.item_id > MAX(state.seen_through_item_id, ?) AND item.created_at <= ?
				AND item.wakes = 1 AND item.kind <> 'tool_result'
			LIMIT 1`, memberId, after, until) !== undefined;
	}

	/** 数据库里的一行转成时间线条目；直接输入的附件按 ID 取出附件信息。坏 payload 用占位，不让整个时间线打不开。 */
	private toItem(row: ITimelineRow): TimelineItem {
		return toItem(row, this.attachments);
	}

	private isAi(memberId: string): boolean {
		return this.db.get<{ type: string }>('SELECT type FROM members WHERE member_id = ?', memberId)?.type === 'ai';
	}

	/** 成员开没开时间感知：member.json 没写时开着。只在收到内容时看，改了只影响之后收到的。 */
	private timeAware(memberId: string): boolean {
		const row = this.db.get<{ definition_json: string }>('SELECT definition_json FROM members WHERE member_id = ?', memberId);
		return row !== undefined && (JSON.parse(row.definition_json) as { timeAwareness?: boolean }).timeAwareness !== false;
	}

	/** 收到的内容要不要带时间（运行时设计第 5 部分「时间」）：只和上下文里还留着的内容带的时间比，被摘要、删掉、拿出上下文的不算。 */
	private timeNote(memberId: string): ITimeNote | undefined {
		const latest = (full: boolean) => this.db.get<IClock>(
			`SELECT time_at AS at, time_zone AS timeZone FROM timeline_items WHERE member_id = ? AND context_state = 'visible' AND time_text IS NOT NULL${full ? ' AND time_full = 1' : ''} ORDER BY item_id DESC LIMIT 1`,
			memberId,
		);
		return nextTimeNote(latest(true), latest(false), clockAt(this.now()));
	}

	/** 写进时间线。成员开着时间感知时，收到的内容判断要不要带时间，时间和内容在同一行；一次写好几条时，后面的和前面刚写下的比。 */
	private append(memberId: string, entries: readonly IEntry[]): number[] {
		return this.db.transaction(() => {
			const now = Date.now();
			const aware = entries.some(entry => ARRIVALS.has(entry.kind)) && this.timeAware(memberId);
			// 编号分配和插入必须在同一个写事务里；运行时单进程，数据目录锁保证没有第二个写者。
			const base = this.db.get<{ number: number }>('SELECT COALESCE(MAX(content_number), 0) AS number FROM timeline_items WHERE member_id = ?', memberId)?.number ?? 0;
			const itemIds = entries.map((entry, index) => {
				const note = aware && ARRIVALS.has(entry.kind) ? this.timeNote(memberId) : undefined;
				return this.db.run(
					'INSERT INTO timeline_items (member_id, content_number, kind, message_id, request_id, payload_json, wakes, context_state, time_text, time_at, time_zone, time_full, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
					memberId, base + index + 1, entry.kind, entry.messageId ?? null, entry.requestId ?? null,
					entry.payload === undefined ? null : JSON.stringify(entry.payload), entry.wakes ? 1 : 0, entry.contextState ?? 'visible',
					note?.text ?? null, note?.at ?? null, note?.timeZone ?? null, note === undefined ? null : note.full ? 1 : 0, now,
				).lastId;
			});
			this.events.emit({ type: 'timeline.appended', memberId, itemIds });
			return itemIds;
		});
	}
}

const EMPTY_COUNTS: IContentCounts = { summaries: 0, messages: 0, thinking: 0, outputs: 0, calls: 0, events: 0 };

function summaryOf(payload: unknown, row: ITimelineRow): ISummary {
	const value = payload && typeof payload === 'object' ? payload as Partial<ISummary> : undefined;
	return {
		text: typeof value?.text === 'string' ? value.text : UNREADABLE,
		keywords: Array.isArray(value?.keywords) ? value.keywords : [],
		anchorContentNumber: typeof value?.anchorContentNumber === 'number' ? value.anchorContentNumber : row.content_number,
		startTime: typeof value?.startTime === 'number' ? value.startTime : row.created_at,
		endTime: typeof value?.endTime === 'number' ? value.endTime : row.created_at,
		rangeText: typeof value?.rangeText === 'string' ? value.rangeText : '',
		counts: value?.counts ?? EMPTY_COUNTS,
	};
}

function omissionOf(payload: unknown, row: ITimelineRow): IOmission {
	const value = payload && typeof payload === 'object' ? payload as Partial<IOmission> : undefined;
	return {
		...(Number.isSafeInteger(value?.throughItemId) && { throughItemId: value!.throughItemId }),
		anchorContentNumber: typeof value?.anchorContentNumber === 'number' ? value.anchorContentNumber : row.content_number,
		startTime: typeof value?.startTime === 'number' ? value.startTime : row.created_at,
		endTime: typeof value?.endTime === 'number' ? value.endTime : row.created_at,
		rangeText: typeof value?.rangeText === 'string' ? value.rangeText : '',
		count: typeof value?.count === 'number' ? value.count : 0,
	};
}

/** 直接使用已解析的 payload。缺失或无效的附件占住原序号，避免旧链接指向别的附件。 */
function userInputOf(value: Record<string, unknown> | undefined, attachments: Attachments): IUserInput {
	const text = typeof value?.text === 'string' ? value.text : UNREADABLE;
	if (!Array.isArray(value?.attachments)) return { text, attachments: [] };
	return {
		text, attachments: value.attachments.map(id => {
			const attachmentId = typeof id === 'string' ? id : '';
			if (attachmentId) {
				try { return attachments.require(attachmentId); }
				catch { /* 读不到附件时保留占位。 */ }
			}
			return { attachmentId, resourceId: '', name: UNREADABLE, kind: 'file', mimeType: 'application/octet-stream', size: 0, path: '' };
		}),
	};
}

function toItem(row: ITimelineRow, attachments: Attachments): TimelineItem {
	const base = {
		itemId: row.item_id, contentNumber: row.content_number, wakes: row.wakes === 1, contextState: row.context_state, summaryItemId: row.summary_item_id, createdAt: row.created_at,
		...row.time_text === null ? {} : { time: { text: row.time_text, at: row.time_at!, timeZone: row.time_zone!, full: row.time_full === 1 } },
	};
	let payload: unknown;
	try {
		payload = row.payload_json === null ? undefined : JSON.parse(row.payload_json);
	} catch {
		// 迁移遇到坏 JSON 时保留原值；摘要/说明用占位继续显示，不让整个时间线打不开。
		payload = undefined;
	}
	const value = payload && typeof payload === 'object' ? payload as Record<string, unknown> : undefined;
	const unreadableNotice = (): TimelineItem => ({ ...base, kind: 'change_notice', notice: { text: UNREADABLE, brief: UNREADABLE } });
	const hasString = (key: string): boolean => typeof value?.[key] === 'string';
	switch (row.kind) {
		case 'message': return { ...base, kind: 'message', messageId: row.message_id! };
		case 'group_event':
			if (!hasString('type') || !hasString('groupId') || !hasString('groupName')) return unreadableNotice();
			return { ...base, kind: 'group_event', event: payload as IGroupEvent };
		case 'model_output':
			// timeline_items_output_idx 的 json_extract 会让坏 JSON 在写入时就失败；这里只防合法 JSON 但形状不对。
			if (!hasString('type')) return unreadableNotice();
			return { ...base, kind: 'model_output', requestId: row.request_id!, runId: row.run_id!, output: payload as IModelOutputItem };
		case 'tool_result':
			if (!hasString('callId') || !hasString('name') || !hasString('output')) return unreadableNotice();
			return { ...base, kind: 'tool_result', requestId: row.request_id!, runId: row.run_id!, result: payload as IToolResult };
		case 'task_result':
			if (!hasString('taskId') || !hasString('toolName') || !hasString('status') || !hasString('output')) return unreadableNotice();
			return { ...base, kind: 'task_result', task: payload as ITaskResult };
		case 'terminal_event':
			if (!hasString('terminalId') || !hasString('event')) return unreadableNotice();
			return { ...base, kind: 'terminal_event', event: payload as ITerminalEvent };
		case 'external_event':
			if (!hasString('source') || !hasString('text') || !value || !value['meta'] || typeof value['meta'] !== 'object') return unreadableNotice();
			return { ...base, kind: 'external_event', external: payload as IExternalEventItem };
		case 'user_input': return { ...base, kind: 'user_input', input: userInputOf(value, attachments) };
		case 'reminder':
			if (!hasString('note') || !hasString('time') || !hasString('timeZone')) return unreadableNotice();
			return { ...base, kind: 'reminder', reminder: payload as IReminderFired };
		case 'summary': return { ...base, kind: 'summary', summary: summaryOf(payload, row) };
		case 'omission': return { ...base, kind: 'omission', omission: omissionOf(payload, row) };
		case 'memory_change':
			if (!value || !Array.isArray(value['operations']) || typeof value['length'] !== 'number') return { ...base, kind: 'memory_change', change: { operations: [], length: 0 } };
			return { ...base, kind: 'memory_change', change: payload as IMemoryChange };
		case 'pruning':
			if (!value || !value['counts'] || typeof value['counts'] !== 'object') return { ...base, kind: 'pruning', pruning: { counts: EMPTY_COUNTS } };
			return { ...base, kind: 'pruning', pruning: payload as IPruning };
		case 'optimization':
			if (!hasString('trigger') || !hasString('status') || !value || !value['estimate'] || !Array.isArray(value['requests'])) {
				return {
					...base, kind: 'optimization', optimization: {
						trigger: 'manual', status: 'failed', error: UNREADABLE, startedAt: row.created_at, endedAt: row.created_at,
						estimate: { before: 0, after: null }, requests: [],
					},
				};
			}
			return { ...base, kind: 'optimization', optimization: payload as IOptimization };
		case 'change_notice':
			if (!hasString('text') || !hasString('brief')) return unreadableNotice();
			return { ...base, kind: 'change_notice', notice: payload as IChangeNotice };
		case 'plan':
			if (!value || !Array.isArray(value['items'])) return unreadableNotice();
			return { ...base, kind: 'plan', plan: { items: value['items'], ...(hasString('text') ? { text: value['text'] as string } : {}) } };
	}
}
