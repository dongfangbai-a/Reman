import { USER_INPUT_SOURCE, type Describer } from './describe.ts';
import type { Database } from '../database/database.ts';
import type { IMember, Members } from '../members/members.ts';
import type { IMessage, Messages } from '../messages/messages.ts';
import type { IModelRef } from '../models/config.ts';
import { planNoteText } from '../plans/plans.ts';
import { resourceImage, type ImageMetadata, type Resources } from '../resources/resources.ts';
import { TOOL_NO_RESULT, placeOf, type IContextPlace, type IContextShapeRow, type IModelOutputItem, type IOmission, type ISummary, type Timeline, type TimelineItem } from '../timeline/timeline.ts';
import { memorySection, type ContextSnapshots, type IContextSnapshot } from './snapshots.ts';
import { ESTIMATE_VERSION, estimateTokens, fingerprint, replayUsage, unitTokens, type IUnitTokens, type ReplayUsage } from './tokens.ts';

const formatKeywordsLine = (keywords: readonly string[]) => keywords.length > 0 ? `\n\nKeywords: ${keywords.join(', ')}` : '';

export type IncomingItem = Extract<TimelineItem, { kind: 'message' | 'group_event' | 'task_result' | 'terminal_event' | 'external_event' | 'user_input' | 'reminder' | 'change_notice' | 'plan' }>;
type RunItem = Extract<TimelineItem, { kind: 'model_output' | 'tool_result' }>;
type SummaryItem = Extract<TimelineItem, { kind: 'summary' }>;
type OmissionItem = Extract<TimelineItem, { kind: 'omission' }>;

/**
 * 上下文的一条内容：收到的一条消息或群聊变动；自己的一次模型请求（全部输出和这些工具调用的结果，不拆开）；
 * 一条摘要；或者没放进上下文的内容的说明。
 * number 是这一条开头的成员内内容编号，压缩时用它指明内容：写在输入最前面一条单独的用户消息里，
 * 从它到下一条编号消息之前的内容都属于它。成员自己的输出只有调用了工具的请求有编号，用这次回复第一项内容的编号；
 * 没调用工具的请求没有编号，是 null，它的内容属于前面最近的一条编号。摘要和说明用它们代替的最早那条内容的编号。
 */
export type ContextUnit =
	| { readonly kind: 'incoming'; readonly number: number; readonly requestId: null; readonly items: readonly [IncomingItem]; readonly itemIds: readonly number[]; readonly input: readonly object[]; readonly tokens: IUnitTokens }
	| { readonly kind: 'request'; readonly number: number | null; readonly requestId: number; readonly runId: number; readonly origin?: IModelRef; readonly cipher: boolean; readonly items: readonly RunItem[]; readonly itemIds: readonly number[]; readonly input: readonly object[]; readonly tokens: IUnitTokens }
	| { readonly kind: 'summary'; readonly number: number; readonly requestId: null; readonly items: readonly [SummaryItem]; readonly itemIds: readonly number[]; readonly input: readonly object[]; readonly tokens: IUnitTokens }
	| { readonly kind: 'omission'; readonly number: number; readonly requestId: null; readonly items: readonly [OmissionItem]; readonly itemIds: readonly number[]; readonly throughItemId?: number; readonly input: readonly object[]; readonly tokens: IUnitTokens };

/**
 * 一个单元的形状和估算：算用量、判断能不能压缩只要这些，不读内容。
 * 拼好的 ContextUnit 也满足它（带着 items 和 input），所以同一个单元的估算只算一次。
 */
export interface IUnitShape {
	readonly kind: 'incoming' | 'request' | 'summary' | 'omission';
	readonly number: number | null;
	readonly requestId: number | null;
	readonly itemIds: readonly number[];
	readonly tokens: IUnitTokens;
	readonly throughItemId?: number;
}

type CachedUnit = Pick<IUnitShape, 'kind' | 'number' | 'tokens' | 'throughItemId'> & { readonly nativeCipher: boolean };

/** 一个成员的单元估算缓存：units 按单元记估算；usable 记请求类的条目能不能按种类用（查过就在里面，值是结果）。 */
interface IUnitCache {
	readonly basis: string;
	readonly model: (IModelRef & { vision: boolean }) | undefined;
	readonly units: Map<string, CachedUnit>;
	readonly usable: Map<number, boolean>;
}

/** 在上下文里的一个单元的位置和形状，还没读内容。 */
interface IPlacedUnit {
	readonly kind: 'incoming' | 'request' | 'summary' | 'omission';
	/** 摘要和说明是它们代替的最早那条的编号，收到的内容是它自己的编号；请求单元的编号要看有没有调用工具， materialize 时才知道。 */
	readonly number: number | null;
	readonly requestId: number | null;
	readonly itemIds: readonly number[];
	readonly place: IContextPlace;
	readonly at: number;
	readonly before: boolean;
	readonly noticeText?: string;
}

interface IRequestUsage {
	readonly request_id: number;
	readonly reasoning_tokens?: number | null;
	readonly output_tokens?: number | null;
	readonly item_count?: number | null;
}

interface IRequestInfo extends IModelRef, IRequestUsage {
	readonly run_id: number;
}

/** 上下文里一条输入的来源；预览据此判断类型和颜色，不解析消息文字。 */
export type ContextInputKind =
	| 'developer' | 'context' | 'user_input' | 'direct' | 'group' | 'external'
	| 'group_event' | 'task_result' | 'terminal_event' | 'reminder' | 'change_notice' | 'plan'
	| 'summary' | 'omission' | 'number' | 'output' | 'thinking' | 'call' | 'result' | 'other';

/**
 * 拼好的上下文，和拼的时候时间线上最新的一条。请求按 seenThroughItemId 记下看到了哪里：拼完以后才到的内容不在这次的输入里，
 * 留到下一次请求，不能拿发请求时最新的一条代替。
 */
export interface IBuiltContext {
	readonly metadata: ImageMetadata;
	readonly units: readonly ContextUnit[];
	/** 拼 units 时已经取过的消息，预览判来源类型时直接复用。 */
	readonly messages: ReadonlyMap<number, IMessage>;
	readonly seenThroughItemId: number;
}

/**
 * 构造发给模型的输入：开头是身份和运行规则（开发者消息），和一条用户消息（成员设定、记忆、运行环境和通讯录）；
 * 后面是时间线。没有每次请求重新生成的部分：前面的内容不变，缓存才能命中，有的服务连上一次的输出也缓存，输出前面的内容也不能变。
 * 记忆、运行环境和通讯录都是快照（见 Memories 和 ContextSnapshots）；时间由收到的内容带着，收到时写下就不改（运行时设计第 5 部分「时间」）。
 */
export class ContextBuilder {
	private readonly db: Database;
	private readonly members: Members;
	private readonly messages: Messages;
	private readonly timeline: Timeline;
	private readonly describer: Describer;
	private readonly snapshots: ContextSnapshots;
	private readonly currentModel: (member: IMember) => (IModelRef & { vision: boolean }) | undefined;
	private readonly resources: Resources;
	private readonly unitCaches = new Map<string, IUnitCache>();

	/** currentModel：成员现在用的模型，配置有误时是 undefined。 */
	constructor(
		db: Database, members: Members, messages: Messages, timeline: Timeline, describer: Describer, snapshots: ContextSnapshots,
		currentModel: ContextBuilder['currentModel'], resources: Resources,
	) {
		this.db = db;
		this.members = members;
		this.messages = messages;
		this.timeline = timeline;
		this.describer = describer;
		this.snapshots = snapshots;
		this.currentModel = currentModel;
		this.resources = resources;
	}

	forget(memberId: string): void {
		this.unitCaches.delete(memberId);
	}

	/**
	 * 输入开头的固定内容。只有运行时定的规定（身份和运行规则）用开发者消息；成员设定、记忆、运行环境和通讯录是放进上下文的内容，
	 * 合成一条用户消息，按变得多快排：设定是用户写的，记忆是成员自己写的，群名和成员名是别人起的，都不该带着开发者的权限。
	 */
	prefix(member: IMember, snapshot = this.snapshots.current(member)): object[] {
		return [...snapshot.prefix];
	}

	memorySection(member: IMember, snapshot = this.snapshots.current(member)): string | undefined {
		return memorySection(snapshot.memory);
	}

	/** 只读预览按正式追加的顺序模拟条目与成员内编号。 */
	previewNotices(memberId: string, snapshot: IContextSnapshot): ContextUnit[] {
		if (!snapshot.notices.length) return [];
		const next = this.timeline.nextContentNumber(memberId);
		return snapshot.notices.map((notice, index) => {
			const number = next + index;
			const item: IncomingItem = {
				kind: 'change_notice', itemId: -(index + 1), contentNumber: number, wakes: false, contextState: 'visible',
				createdAt: 0, summaryItemId: null, time: undefined, notice,
			};
			const input = [numberMessage(number), userMessage(notice.text)];
			return { kind: 'incoming', items: [item], itemIds: [item.itemId], number, requestId: null, input, tokens: unitTokens('incoming', true, input) };
		});
	}

	/**
	 * 拼一次上下文，同时记下拼到了哪一条。
	 * 每个单元的估算也在这里算好存进缓存：之后按形状取用量（unitInfos）不用再读内容。
	 */
	build(memberId: string, through?: number, memoryReplay = this.snapshots.memoryReplay(memberId)): IBuiltContext {
		const cache = this.unitCache(memberId);
		const metadata: ImageMetadata = new Map();
		const { units, messages } = this.unitsWithMessages(memberId, cache, memoryReplay, through, metadata);
		cache.units.clear();
		for (const unit of units) cache.units.set(unitKey(unit, memoryReplay.get(unit.itemIds[0]!)), cachedUnit(unit, cache.model));
		return { units, messages, metadata, seenThroughItemId: through ?? this.timeline.latestItemId(memberId) };
	}

	/**
	 * 预览用：和 input() 一一对应的来源类型。开头两项是开发者规则和开头那条用户消息。
	 */
	inputKinds(built: IBuiltContext): ContextInputKind[] {
		return ['developer', 'context', ...built.units.flatMap(unit => this.unitKinds(unit, built.messages))];
	}

	/** 一个单元里每条输入的来源类型。消息一次批量取，避免逐条点查。 */
	private unitKinds(unit: ContextUnit, messages: ReadonlyMap<number, IMessage>): ContextInputKind[] {
		// 有编号的单元第一项是只有编号的用户消息，后面才是正文。
		const kinds = unit.input.map(inputKind);
		if (unit.number !== null) kinds[0] = 'number';
		switch (unit.kind) {
			case 'incoming': {
				const item = unit.items[0];
				if (item.kind === 'message') {
					const message = messages.get(item.messageId);
					return [kinds[0]!, message ? message.conversation.kind === 'direct' ? 'direct' : 'group' : 'other'];
				}
				return [kinds[0]!, item.kind === 'external_event' ? 'external' : item.kind];
			}
			case 'summary': return [kinds[0]!, 'summary'];
			case 'omission': return [kinds[0]!, 'omission'];
			default: return kinds;
		}
	}

	/**
	 * 一次正常请求的输入。built 是请求前判断要不要压缩时拼好的，之后没有变动就直接用，不再拼一次。
	 * 时间由收到的内容带着，照着读，这里不判断要不要加（运行时设计第 5 部分「时间」）。
	 */
	input(prefix: readonly object[], built: IBuiltContext): object[] {
		return [...prefix, ...built.units.flatMap(unit => unit.input)];
	}

	/**
	 * 进上下文的内容，按模型看到的先后排列。收到的内容按「模型什么时候看到」排：一次请求发出后才到的消息，
	 * 排在这次请求的输出和工具结果后面。摘要排在它覆盖的最早那条内容的位置，没放进上下文的内容的说明排在
	 * 第一条被拿掉的内容的位置；被摘要、删掉或拿掉的内容不出现。
	 * 只读在上下文里的条目，按写进时间线、请求发出时存下的位置排，耗时和时间线多长无关（运行时设计第 5 部分「上下文里的先后」）。
	 */
	units(memberId: string): ContextUnit[] {
		return this.unitsWithMessages(memberId, this.unitCache(memberId), this.snapshots.memoryReplay(memberId)).units;
	}

	/**
	 * 每个单元的形状和估算，按模型看到的先后排，和 units() 的顺序一样。
	 * 估算有缓存：缓存里没有的单元才读它的内容来算（见 unitCache）。上下文用量、能不能压缩用这个，不必每次读全部内容。
	 */
	unitInfos(memberId: string, memoryReplay = this.snapshots.memoryReplay(memberId)): IUnitShape[] {
		const cache = this.unitCache(memberId);
		const entries = this.placedUnits(memberId, cache, this.timeline.inContextShape(memberId), memoryReplay);
		const keys = entries.map(entry => unitKey(entry, entry.noticeText));
		// 缓存里没有的单元才读内容，一次读完：冷缓存时和拼一遍上下文的代价一样，之后只读新增的那几个单元。
		// 图片资源在时间线之外，可以丢失或恢复，只为这些单元重验资源头。
		const missing: IPlacedUnit[] = [];
		const candidates = new Map<number, number>();
		for (let i = 0; i < entries.length; i++) {
			const cached = cache.units.get(keys[i]!);
			if (!cached || cached.tokens.images) missing.push(entries[i]!);
			else if (cached.nativeCipher) candidates.set(entries[i]!.requestId!, i);
		}
		// 不重读正文。仅原生密文的计量依赖实报；同一组实报修订或完整性变化时才重新读这一组。
		if (candidates.size && cache.model) {
			for (const row of this.reports([...candidates.keys()], cache.model, false)) {
				const index = candidates.get(row.request_id)!;
				const previous = cache.units.get(keys[index]!)!.tokens.usage;
				const usage = completeUsage(row, entries[index]!.itemIds.length);
				if (usage?.kind !== previous?.kind || usage?.tokens !== previous?.tokens) missing.push(entries[index]!);
			}
		}
		if (missing.length > 0) {
			const units = this.readUnits(memberId, missing, cache, undefined, new Map()).units;
			for (const unit of units) cache.units.set(unitKey(unit, memoryReplay.get(unit.itemIds[0]!)), cachedUnit(unit, cache.model));
		}
		// 已经不在上下文里的单元不留着：压缩、拿出上下文后缓存和上下文一样大。
		const current = new Set(keys);
		for (const key of cache.units.keys()) if (!current.has(key)) cache.units.delete(key);
		return entries.map((entry, index) => {
			const cached = cache.units.get(keys[index]!)!;
			return { kind: entry.kind, number: cached.number, requestId: entry.requestId, itemIds: entry.itemIds, tokens: cached.tokens, throughItemId: cached.throughItemId };
		});
	}

	/**
	 * 单元估算的缓存，按「种类 + 请求或条目 ID + 这一组条目」记：一次请求的输出和工具结果到齐之前，单元的内容会变，键也跟着变。
	 * 单元的输入只取决于它的内容和成员现在用的模型（别的模型产生的请求，思考按另一种方式带回）：
	 * 内容写进时间线后不再改，模型变了就整体换掉。每个成员一份，换成员不会互相清空。
	 * 消息的来源行里带着对方和群聊的名字，是拼的时候现查的：成员名和群名现在建了就不能改，所以不影响缓存。
	 * 哪天能改名了，要在这里加一个通讯录版本号之类的东西，否则缓存里的估算会停在旧名字上。
	 */
	private unitCache(memberId: string): IUnitCache {
		const member = this.members.get(memberId);
		const model = member?.type === 'ai' ? this.currentModel(member) : undefined;
		const basis = JSON.stringify([ESTIMATE_VERSION, model?.provider, model?.model, model?.vision]);
		// 未提交条目可能回滚并重用 ID，不把这次的估算放进已提交的缓存。
		if (this.db.inTransaction) return { basis, model, units: new Map(), usable: new Map() };
		const stored = this.unitCaches.get(memberId);
		if (stored?.basis === basis) return stored;
		// 估算跟着模型和视觉能力变，整体重算；usable 只看 payload，和它们无关，留着不用再解析一遍。
		const cache: IUnitCache = { basis, model, units: new Map(), usable: stored?.usable ?? new Map() };
		this.unitCaches.set(memberId, cache);
		return cache;
	}

	/** 拼上下文时一次取完收到的消息；build 和预览判来源类型共用这一份。 */
	private unitsWithMessages(memberId: string, cache: IUnitCache, memoryReplay: ReadonlyMap<number, string | null>, through?: number, metadata?: ImageMetadata): { readonly units: ContextUnit[]; readonly messages: ReadonlyMap<number, IMessage> } {
		const { rows, items } = this.timeline.inContext(memberId, through);
		return this.readUnits(memberId, this.placedUnits(memberId, cache, rows, memoryReplay, items), cache, items, metadata);
	}

	/** 从已经解析的输出区分普通组和纯密文组。普通组只查来源，密文组仅对原生回放核对条数。 */
	private requestInfo(entries: readonly IPlacedUnit[], items: ReadonlyMap<number, TimelineItem>, target?: IModelRef) {
		const ordinary: number[] = [], encrypted: number[] = [];
		for (const entry of entries) {
			if (entry.requestId === null) continue;
			let cipher = false;
			for (const id of entry.itemIds) {
				const item = items.get(id);
				if (item?.kind !== 'model_output' || item.output.type !== 'reasoning') continue;
				const value = item.output['encrypted_content'];
				cipher = typeof value === 'string' && !!value.trim();
				if (!cipher) break;
			}
			(cipher && target ? encrypted : ordinary).push(entry.requestId);
		}
		const result = new Map<number, IRequestInfo>();
		if (ordinary.length) {
			for (const row of this.db.all<IRequestInfo>(`SELECT request_id, run_id, provider, model FROM model_requests
				WHERE request_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ordinary))) result.set(row.request_id, row);
		}
		if (encrypted.length && target) {
			for (const row of this.reports(encrypted, target, true)) result.set(row.request_id, row);
		}
		return result;
	}

	private reports(ids: readonly number[], target: IModelRef, origin: true): IRequestInfo[];
	private reports(ids: readonly number[], target: IModelRef, origin: false): IRequestUsage[];
	private reports(ids: readonly number[], target: IModelRef, origin: boolean): IRequestUsage[] {
		return this.db.all<IRequestUsage>(`SELECT q.request_id, ${origin ? 'q.run_id, q.provider, q.model,' : ''} q.reasoning_tokens, q.output_tokens,
			CASE WHEN q.provider = ? AND q.model = ? AND q.kind = 'response' AND q.status = 'completed'
				AND (q.reasoning_tokens IS NOT NULL OR q.output_tokens > 0) THEN
				(SELECT count(*) FROM timeline_items t WHERE t.request_id = q.request_id) END AS item_count
			FROM model_requests q WHERE q.request_id IN (SELECT value FROM json_each(?))`, target.provider, target.model, JSON.stringify(ids));
	}

	/** 专用模型恢复原生回放时，才为这些对话侧外来密文批量取实报。 */
	compactionUsage(units: readonly ContextUnit[], target: IModelRef): Map<number, ReplayUsage> {
		const candidates = new Map<number, number>();
		for (const unit of units) {
			if (unit.kind !== 'request' || unit.origin?.provider !== target.provider || unit.origin.model !== target.model) continue;
			if (unit.cipher) candidates.set(unit.requestId, unit.itemIds.length);
		}
		const result = new Map<number, ReplayUsage>();
		if (!candidates.size) return result;
		for (const row of this.reports([...candidates.keys()], target, false)) {
			const usage = completeUsage(row, candidates.get(row.request_id)!);
			if (usage) result.set(row.request_id, usage);
		}
		return result;
	}

	/**
	 * 读出这些单元的内容并拼好输入：条目和收到的消息各一次查询，不一条一条查。
	 * 返回拼好的单元和读到的消息；拼上下文时这份消息直接给预览判来源类型用。
	 */
	private readUnits(
		memberId: string, entries: readonly IPlacedUnit[], cache: IUnitCache,
		items: ReadonlyMap<number, TimelineItem> = this.timeline.getMany(memberId, entries.flatMap(entry => entry.itemIds)), metadata?: ImageMetadata,
	): { readonly units: ContextUnit[]; readonly messages: ReadonlyMap<number, IMessage> } {
		const messages = this.messages.getMany([...items.values()].flatMap(item => item.kind === 'message' ? [item.messageId] : []));
		const info = this.requestInfo(entries, items, cache.model);
		const units = entries.map(entry => this.materialize(memberId, entry, items, messages, cache, metadata, entry.requestId === null ? undefined : info.get(entry.requestId)));
		return { units, messages };
	}

	/**
	 * 在上下文里的单元的位置和形状，按模型看到的先后排：收到的内容按「模型什么时候看到」排，一次请求发出后才到的消息排在这次请求的输出后面；
	 * 摘要和省略说明排在它们替代的最早一条内容的位置。完整组装传入同批已解析的条目，轻量查询只传形状。
	 */
	private placedUnits(memberId: string, cache: IUnitCache, rows: readonly IContextShapeRow[], memoryReplay: ReadonlyMap<number, string | null>, items?: ReadonlyMap<number, TimelineItem>): IPlacedUnit[] {
		// 形状不对的输出和工具结果读出来会降级成一条「不可读」的变动说明：它不是这次请求的一部分，按收到的内容进上下文
		// （和按解析后的种类分组时一样），对应的调用由 requestInput 补一条「没有结果」。
		// 发送时以本次读到的内容为准；只取形状时，才用缓存和批量 SQL 判定。
		const requested = rows.filter(row => row.request_id !== null);
		if (items) {
			for (const row of requested) cache.usable.set(row.item_id, items.get(row.item_id)!.kind === row.kind);
		} else {
			const unseen = requested.filter(row => !cache.usable.has(row.item_id)).map(row => row.item_id);
			for (const [itemId, usable] of this.timeline.usableKinds(memberId, unseen)) cache.usable.set(itemId, usable);
		}
		// 查过的只留还在上下文里的：不然它会跟着时间线一直长。
		const present = new Set(requested.map(row => row.item_id));
		for (const itemId of cache.usable.keys()) if (!present.has(itemId)) cache.usable.delete(itemId);

		// 摘要和说明按它们代替的最早那条内容排：锚点对应的位置一次查完，不一条一条查。
		const anchors = new Map<number, number>();
		for (const row of rows) {
			if (row.kind !== 'summary' && row.kind !== 'omission') continue;
			const item = items?.get(row.item_id);
			anchors.set(row.item_id, item?.kind === 'summary' ? item.summary.anchorContentNumber
				: item?.kind === 'omission' ? item.omission.anchorContentNumber : anchorNumber(row.payload_json, row.content_number));
		}
		const places = this.timeline.placeOfNumbers(memberId, [...anchors.values()]);

		const placed: IPlacedUnit[] = [];
		const requests = new Map<number, { itemIds: number[]; place: IContextPlace; firstNumber: number }>();
		for (const row of rows) {
			if (row.request_id !== null && cache.usable.get(row.item_id) === true) {
				const request = requests.get(row.request_id) ?? requests.set(row.request_id, { itemIds: [], place: placeOf(row), firstNumber: row.content_number }).get(row.request_id)!;
				request.itemIds.push(row.item_id);
			} else if (row.kind === 'summary' || row.kind === 'omission') {
				// 摘要和说明排在它们代替的最早那条内容的位置；坏 payload 没有锚点，用自己的编号。
				const anchor = anchors.get(row.item_id)!;
				placed.push({
					kind: row.kind, number: anchor, requestId: null, itemIds: [row.item_id],
					// placeOfNumbers 给每个查过的编号都放了位置（查不到时是「排在最后」），这里一定有。
					place: places.get(anchor)!, at: anchor, before: true,
				});
			} else {
				const noticeText = row.kind === 'change_notice' ? memoryReplay.get(row.item_id) : undefined;
				if (noticeText === null) continue;
				placed.push({
					kind: 'incoming', number: row.content_number, requestId: null, itemIds: [row.item_id], noticeText,
					place: placeOf(row), at: row.content_number, before: false,
				});
			}
			// 记忆变动、删除记录、压缩记录给使用者看，不进上下文，查询里已经滤掉。
		}
		for (const [requestId, { itemIds, place, firstNumber }] of requests) {
			placed.push({ kind: 'request', number: null, requestId, itemIds, place, at: firstNumber, before: false });
		}
		const order = (requestId: number | null) => requestId ?? Number.MAX_SAFE_INTEGER;
		placed.sort((left, right) => order(left.place.requestId) - order(right.place.requestId)
			|| Number(left.place.reply) - Number(right.place.reply)
			|| left.at - right.at
			|| Number(right.before) - Number(left.before)
			|| left.itemIds[0]! - right.itemIds[0]!);
		return placed;
	}

	/** 把一个单元的内容拼成它在上下文里的输入，并估算 token。items 和 messages 是已经读出来的。 */
	private materialize(memberId: string, entry: IPlacedUnit, items: ReadonlyMap<number, TimelineItem>, messages: ReadonlyMap<number, IMessage>, cache: IUnitCache, metadata?: ImageMetadata, info?: IRequestInfo): ContextUnit {
		const previous = cache.units.get(unitKey(entry, entry.noticeText));
		const vision = cache.model?.vision;
		if (entry.kind === 'request') {
			const group = entry.itemIds.map(itemId => items.get(itemId) as RunItem);
			const foreign = !!info && !!cache.model && (info.provider !== cache.model.provider || info.model !== cache.model.model);
			const { input, number } = requestInput(group, foreign);
			const usage = info && completeUsage(info, group.length);
			return {
				kind: 'request', number, requestId: entry.requestId!, runId: info?.run_id ?? 0, items: group, itemIds: entry.itemIds, input,
				origin: info && { provider: info.provider, model: info.model }, cipher: !!info && 'item_count' in info,
				tokens: this.replayTokens('request', number !== null, input, vision, previous, usage, metadata),
			};
		}
		const item = items.get(entry.itemIds[0]!)!;
		const number = entry.number!;
		if (entry.kind === 'incoming') {
			const incoming = item as IncomingItem;
			const input = this.incomingInput(memberId, incoming, incoming.kind === 'message' ? messages.get(incoming.messageId) : undefined, entry.noticeText);
			return { kind: 'incoming', number, requestId: null, items: [incoming], itemIds: entry.itemIds, input, tokens: this.replayTokens('incoming', true, input, vision, previous, undefined, metadata) };
		}
		const input = entry.kind === 'summary' ? summaryMessage((item as SummaryItem).summary, number) : omissionInput((item as OmissionItem).omission, number);
		const single = [item as SummaryItem | OmissionItem] as readonly [SummaryItem] | readonly [OmissionItem];
		return entry.kind === 'summary'
			? { kind: 'summary', number, requestId: null, items: single as readonly [SummaryItem], itemIds: entry.itemIds, input, tokens: unitTokens('summary', true, input, false, previous) }
			: { kind: 'omission', number, requestId: null, items: single as readonly [OmissionItem], itemIds: entry.itemIds, throughItemId: (item as OmissionItem).omission.throughItemId, input, tokens: unitTokens('omission', true, input, false, previous) };
	}

	/** 只换估算用的副本，发送和跨模型整理仍从原始资源引用组装。 */
	private replayTokens(kind: 'incoming' | 'request', numbered: boolean, input: object[], vision?: boolean, previous?: CachedUnit, usage?: ReplayUsage, metadata?: ImageMetadata) {
		const images = hasImages(input);
		return unitTokens(kind, numbered, images ? this.resources.describe(input, vision, true, metadata) : input, images, previous, usage);
	}

	/** 仅当正式读取发现变化时，按同一批内存元数据更新涉及的单元，不再访问文件。 */
	withImages(units: readonly ContextUnit[], vision: boolean, metadata: ImageMetadata, changed: ReadonlySet<string>): ContextUnit[] {
		return units.map(unit => {
			if (!unit.tokens.images || !hasImages(unit.input, changed)) return unit;
			const measured = this.resources.describe(unit.input, vision, true, metadata);
			return { ...unit, tokens: unitTokens(unit.kind, unit.number !== null, measured, true, undefined, unit.tokens.usage) };
		});
	}

	/** 工具结果替代的是缺结果占位，不增加调用项。只有能核对这个请求的当前整组时才走增量。 */
	resultDelta(memberId: string, requestId: number, previous: string) {
		const group = this.timeline.forRequest(memberId, requestId).filter((item): item is RunItem =>
			item.contextState === 'visible' && (item.kind === 'model_output' || item.kind === 'tool_result'));
		const model = this.currentModel(this.members.requireAi(memberId));
		if (!model || !group.length) return;
		const input = requestInput(group, false).input;
		const tokens = this.replayTokens('request', true, input, model.vision);
		if (tokens.output?.digest !== previous) return;
		return tokens;
	}

	/** 收到的一条内容在上下文里估算多少 token；不是收到的内容、或已经不在上下文里时是 0。 */
	incomingTokens(viewerMemberId: string, item: TimelineItem): number {
		return this.incomingSize(viewerMemberId, item).tokens;
	}

	incomingSize(viewerMemberId: string, item: TimelineItem) {
		if (!isIncoming(item) || item.contextState !== 'visible') return { tokens: 0, images: false };
		const noticeText = item.kind === 'change_notice' && Array.isArray(item.notice.parts) && item.notice.parts.some(part => part?.key === 'memory')
			? this.snapshots.memoryReplay(viewerMemberId).get(item.itemId) : undefined;
		if (noticeText === null) return { tokens: 0, images: false };
		const input = this.incomingInput(viewerMemberId, item, undefined, noticeText);
		const images = hasImages(input);
		const measured = images ? this.resources.describe(input, this.currentModel(this.members.requireAi(viewerMemberId))?.vision, true) : input;
		return { tokens: estimateTokens(measured), images };
	}

	/**
	 * 收到的一条内容在上下文里的样子：第一条是只有编号的用户消息（带着时间时写在编号后面），第二条是正文。
	 * 用户直接说的话开头写明来源，消息的来源由说明行带着；图片附件跟在文字中间。
	 */
	private incomingInput(viewerMemberId: string, item: IncomingItem, message?: IMessage, noticeText?: string): object[] {
		const number = numberMessage(item.contentNumber, item.time?.text);
		if (item.kind !== 'message' && item.kind !== 'user_input') return [number, userMessage(noticeText ?? this.incomingText(viewerMemberId, item))];
		const source = item.kind === 'user_input' ? USER_INPUT_SOURCE : undefined;
		const parts = item.kind === 'message'
			? this.describer.messageParts(viewerMemberId, message ?? this.messages.get(item.messageId)!)
			: this.describer.userInputParts(item.input);
		const content = parts.map(part => part.type === 'text' ? { type: 'input_text', text: part.text } : resourceImage(part.resourceId));
		if (source && parts[0]?.type === 'text') content[0] = { type: 'input_text', text: `${source}\n${parts[0].text}` };
		else if (source) content.unshift({ type: 'input_text', text: source });
		return [number, { type: 'message', role: 'user', content }];
	}

	/** 收到的一条内容在上下文里的文字，不含编号。 */
	private incomingText(viewerMemberId: string, item: IncomingItem): string {
		switch (item.kind) {
			case 'message': return this.describer.message(viewerMemberId, this.messages.get(item.messageId)!);
			case 'group_event': return this.describer.groupEvent(viewerMemberId, item.event);
			case 'task_result': return this.describer.taskResult(item.task);
			case 'terminal_event': return this.describer.terminalEvent(item.event);
			case 'external_event': return this.describer.externalEvent(item.external);
			case 'user_input': return this.describer.userInput(item.input);
			case 'reminder': return this.describer.reminder(item.reminder);
			case 'change_notice': return item.notice.text;
			case 'plan': return typeof item.plan.text === 'string' ? item.plan.text : planNoteText(item.plan.items);
		}
	}
}

function hasImages(input: readonly object[], changed?: ReadonlySet<string>): boolean {
	return input.some(item => {
		const parts = 'output' in item ? item.output : 'content' in item ? item.content : undefined;
		return Array.isArray(parts) && parts.some(part => part?.type === 'input_image'
			&& (!changed || typeof part.image_url === 'string' && part.image_url.startsWith('resource:') && changed.has(part.image_url.slice(9))));
	});
}

/** 同一批内容可能交给另一个模型整理。按原请求的来源决定思考怎么带，编号和工具结果仍然成组。 */
export function compactionInput(unit: ContextUnit, target: IModelRef): readonly object[] {
	if (unit.kind !== 'request') return unit.input;
	const foreign = unit.origin?.provider !== target.provider || unit.origin.model !== target.model;
	return requestInput(unit.items, foreign).input;
}

/**
 * 一次请求的输出和工具结果，以及这次请求的编号：调用了工具的请求在输入最前面加一条只有编号的用户消息，
 * 用这次回复第一项输出的成员内编号。输出在执行工具之前写进时间线，执行期间收到的内容编号都比它大，排在它后面，
 * 编号和先后一致。没调用工具的请求没有编号。编号放在输出和调用之前：调用和结果仍然紧挨着，不会被隔开。
 * 运行停止时调用的结果都会记下；还是没有结果的（运行时崩溃、内部出错），补一条说明，保证调用和结果成对。
 * foreign：这次请求是别的模型产生的，思考按别的模型的规则带回。
 */
function requestInput(group: readonly RunItem[], foreign: boolean): { input: object[]; number: number | null } {
	const output: object[] = [];
	const calls: string[] = [];
	// 先把输出和调用收齐，再处理结果：坏掉的 model_output 降级后，不能把同组的 tool_result 变成孤立结果。
	for (const item of group) {
		if (item.kind !== 'model_output') continue;
		const replayed = foreign ? foreignOutput(item.output) : replayOutput(item.output);
		if (replayed) output.push(replayed);
		if (item.output.type === 'function_call') calls.push(String(item.output['call_id']));
	}
	const number = calls.length > 0 ? group[0]!.contentNumber : null;
	const answered = new Set<string>();
	const pushResult = (callId: string, text: string, images?: readonly string[]) => {
		output.push({ type: 'function_call_output', call_id: callId, output: images?.length ? [{ type: 'input_text', text }, ...images.map(resourceImage)] : text });
	};
	for (const item of group) {
		if (item.kind !== 'tool_result') continue;
		// 没有对应调用的结果不发；重复结果也只发第一条，避免上游拒绝。
		if (!calls.includes(item.result.callId) || answered.has(item.result.callId)) continue;
		pushResult(item.result.callId, item.result.output, item.result.images);
		answered.add(item.result.callId);
	}
	for (const callId of calls) {
		if (!answered.has(callId)) pushResult(callId, TOOL_NO_RESULT);
	}
	// 有的服务要求工具调用带着思考的明文，别的模型没留下能带回的思考时补一句说明。
	if (foreign && calls.length > 0 && !output.some(item => (item as { type?: unknown }).type === 'reasoning')) output.unshift(plainReasoning(FOREIGN_REASONING));
	return { input: number === null ? output : [numberMessage(number), ...output], number };
}

/** 请求单元里一条输入的类型。请求里的用户消息只有工具结果和结果说明；其余按角色和类型分。 */
function inputKind(value: object): ContextInputKind {
	const record = value as Record<string, unknown>;
	switch (record['type']) {
		case 'function_call': return 'call';
		case 'function_call_output': return 'result';
		case 'reasoning': return 'thinking';
	}
	if (record['role'] === 'assistant') return 'output';
	if (record['role'] === 'developer') return 'developer';
	return 'other';
}

function completeUsage(row: IRequestUsage, size: number): ReplayUsage | undefined {
	return row.item_count === size ? replayUsage(row.reasoning_tokens, row.output_tokens) : undefined;
}

/** 键只定位候选；工具组中间项也可能移出。正式组装仍用完整回放指纹核对内容。 */
function unitKey({ kind, requestId, itemIds }: Pick<IUnitShape, 'kind' | 'requestId' | 'itemIds'>, noticeText?: string | null): string {
	const base = requestId === null ? `${kind}:${itemIds[0]}` : `r:${requestId}:${itemIds.join(',')}`;
	return noticeText == null ? base : `${base}:${fingerprint(noticeText)}`;
}

/** 只留计量，不持有原条目、输入或图片正文。 */
function cachedUnit(unit: ContextUnit, model?: IModelRef): CachedUnit {
	const nativeCipher = unit.kind === 'request' && unit.cipher && !!model && unit.origin?.model === model.model && unit.origin.provider === model.provider;
	return { kind: unit.kind, number: unit.number, tokens: unit.tokens, nativeCipher, throughItemId: unit.kind === 'omission' ? unit.throughItemId : undefined };
}

/** 摘要和说明的锚点：它们代替的最早那条内容的编号。坏 payload 没有锚点，用自己的编号（和时间线条目的兜底一样）。 */
function anchorNumber(payload: string | null, own: number): number {
	try {
		const value = (payload === null ? undefined : JSON.parse(payload)) as { anchorContentNumber?: unknown } | undefined;
		return typeof value?.anchorContentNumber === 'number' ? value.anchorContentNumber : own;
	} catch {
		return own;
	}
}

/** 只有内容编号的用户消息：一行编号，带着时间时写在后面。 */
function numberMessage(contentNumber: number, time?: string): object {
	return userMessage(numberLine(contentNumber, time));
}

/** 内容编号这一行。写明「内容编号」，不和内容里的 issue 编号、标签之类混。收到的内容带着时间时写在编号后面。 */
export function numberLine(contentNumber: number, time?: string): string {
	return `[content ${contentNumber}]${time === undefined ? '' : ` ${time}`}`;
}

export function isIncoming(item: TimelineItem): item is IncomingItem {
	return item.kind === 'message' || item.kind === 'group_event' || item.kind === 'task_result' || item.kind === 'terminal_event'
		|| item.kind === 'external_event' || item.kind === 'user_input' || item.kind === 'reminder' || item.kind === 'change_notice' || item.kind === 'plan';
}

export function developerMessage(text: string): object {
	return { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] };
}

export function userMessage(text: string): object {
	return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
}

/** 摘要在上下文里的样子：编号下面写明它代替的内容的时间范围（压缩时写下的，原样用），成员要找回细节时知道按哪段时间去查。 */
export function summaryMessage(summary: Pick<ISummary, 'text' | 'rangeText' | 'keywords'>, contentNumber: number): object[] {
	const keywords = formatKeywordsLine(summary.keywords);
	const heading = summary.rangeText ? `Summary | Covers ${summary.rangeText}` : 'Summary';
	return [numberMessage(contentNumber), userMessage(`${heading}\n${summary.text}${keywords}`)];
}

/** 没放进上下文的内容的说明，时间范围是拿出上下文时写下的，原样用。会唤醒的可能夹在中间还留着，所以写「里有 N 条」。 */
function omissionInput(omission: IOmission, contentNumber: number): object[] {
	const count = omission.count === 1 ? '1 item' : `${omission.count} items`;
	const heading = omission.rangeText ? `Omitted content | ${count} | ${omission.rangeText}` : `Omitted content | ${count}`;
	const note = omission.count === 1
		? 'This item was omitted from the current context because there was too much content. The original text is still kept.'
		: 'These items were omitted from the current context because there was too much content. The original text is still kept.';
	return [numberMessage(contentNumber), userMessage(`${heading}\n${note}`)];
}

const FOREIGN_REASONING = 'This step was produced by another model, which left no reasoning to carry over.';

/** 别的模型产生的输出：思考的加密部分只有产生它的模型能解开，只带明文；没有明文时把摘要当作明文，都没有就不带。 */
export function foreignOutput(output: IModelOutputItem): object | undefined {
	if (output.type !== 'reasoning') return output;
	const text = joinTexts(output['content']) || joinTexts(output['summary']);
	return text ? plainReasoning(text) : undefined;
}

function joinTexts(parts: unknown): string {
	if (!Array.isArray(parts)) return '';
	return parts.map((part: { text?: unknown }) => typeof part?.text === 'string' ? part.text.trim() : '').filter(Boolean).join('\n');
}

/** 只有明文的思考项。 */
function plainReasoning(text: string): object {
	return { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text }] };
}

/** store=false 时思考项的 id 属于生成它的服务，不能带回；只有非空的 encrypted_content 才带回。 */
export function replayOutput(output: IModelOutputItem): object {
	if (output.type !== 'reasoning') return output;
	const { id: _, encrypted_content: encrypted, ...rest } = output;
	return typeof encrypted === 'string' && encrypted.trim() ? { ...rest, encrypted_content: encrypted } : rest;
}
