import { promptText } from '../prompts/index.ts';
import type { Database } from '../database/database.ts';
import type { IMember, Members } from '../members/members.ts';
import type { Memories } from '../members/memory.ts';
import type { IMessage, Messages } from '../messages/messages.ts';
import type { IModelRef } from '../models/config.ts';
import { planNoteText } from '../plans/plans.ts';
import { resourceImage } from '../resources/resources.ts';
import type { IContextPlace, IModelOutputItem, IOmission, ISummary, Timeline, TimelineItem } from '../timeline/timeline.ts';
import type { Describer } from './describe.ts';
import type { ContextSnapshots } from './snapshots.ts';
import { estimateTokens } from './tokens.ts';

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
	| { readonly kind: 'incoming'; readonly number: number; readonly items: readonly [IncomingItem]; readonly input: readonly object[] }
	| { readonly kind: 'request'; readonly number: number | null; readonly requestId: number; readonly runId: number; readonly items: readonly RunItem[]; readonly input: readonly object[] }
	| { readonly kind: 'summary'; readonly number: number; readonly items: readonly [SummaryItem]; readonly input: readonly object[] }
	| { readonly kind: 'omission'; readonly number: number; readonly items: readonly [OmissionItem]; readonly input: readonly object[] };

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
	private readonly memories: Memories;
	private readonly snapshots: ContextSnapshots;
	private readonly currentModel: (member: IMember) => IModelRef | undefined;

	/** currentModel：成员现在用的模型，配置有误时是 undefined。 */
	constructor(
		db: Database, members: Members, messages: Messages, timeline: Timeline, describer: Describer, memories: Memories, snapshots: ContextSnapshots,
		currentModel: (member: IMember) => IModelRef | undefined,
	) {
		this.db = db;
		this.members = members;
		this.messages = messages;
		this.timeline = timeline;
		this.describer = describer;
		this.memories = memories;
		this.snapshots = snapshots;
		this.currentModel = currentModel;
	}

	/**
	 * 输入开头的固定内容。只有运行时定的规定（身份和运行规则）用开发者消息；成员设定、记忆、运行环境和通讯录是放进上下文的内容，
	 * 合成一条用户消息，按变得多快排：设定是用户写的，记忆是成员自己写的，群名和成员名是别人起的，都不该带着开发者的权限。
	 */
	prefix(member: IMember): object[] {
		const snapshot = this.snapshots.current(member);
		const sections: string[] = [];
		if (member.prompt.trim()) {
			sections.push([promptText().prefix.memberProfileHeading, promptText().prefix.memberProfileIntro, '', member.prompt.trim()].join('\n'));
		}
		const memory = this.memorySection(member.memberId);
		if (memory) sections.push(memory);
		sections.push(snapshot.setting);
		return [
			developerMessage(`${promptText().identity(member.name, member.memberId)}\n\n${promptText().rules(snapshot.canWatch, snapshot.timeAware)}`),
			userMessage(sections.join('\n\n')),
		];
	}

	/** 开头的记忆一节，用快照；记忆为空时没有。 */
	memorySection(memberId: string): string | undefined {
		const memory = this.memories.snapshot(memberId);
		return memory ? [promptText().prefix.memoryHeading, promptText().prefix.memoryIntro, '', memory].join('\n') : undefined;
	}

	/** 拼一次上下文，同时记下拼到了哪一条。 */
	build(memberId: string): IBuiltContext {
		const { units, messages } = this.unitsWithMessages(memberId);
		return { units, messages, seenThroughItemId: this.timeline.latestItemId(memberId) };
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
		return this.unitsWithMessages(memberId).units;
	}

	/** 拼上下文时一次取完收到的消息；build 和预览判来源类型共用这一份。 */
	private unitsWithMessages(memberId: string): { readonly units: ContextUnit[]; readonly messages: ReadonlyMap<number, IMessage> } {
		const entries = this.timeline.inContext(memberId);
		const requestInfo = new Map(this.db.all<{ request_id: number; run_id: number; provider: string; model: string }>(`
			SELECT request_id, run_id, provider, model FROM model_requests WHERE request_id IN (
				SELECT request_id FROM timeline_items WHERE member_id = ? AND context_state = 'visible' AND request_id IS NOT NULL)
		`, memberId).map(row => [row.request_id, row]));
		const member = this.members.get(memberId);
		const target = member?.type === 'ai' ? this.currentModel(member) : undefined;
		// 收到的消息一次取完。
		const messages = this.messages.getMany(entries.flatMap(({ item }) => item.kind === 'message' ? [item.messageId] : []));

		// 每个单元带着排序用的位置：排在哪次请求那里、是不是这次请求的输出、在那里按哪个条目 ID 排；摘要和说明排在它代替的那条前面。
		const placed: { unit: ContextUnit; place: IContextPlace; at: number; before: boolean }[] = [];
		const requests = new Map<number, { items: RunItem[]; place: IContextPlace }>();
		for (const { item, place } of entries) {
			if (item.kind === 'model_output' || item.kind === 'tool_result') {
				const request = requests.get(item.requestId) ?? requests.set(item.requestId, { items: [], place }).get(item.requestId)!;
				request.items.push(item);
			} else if (item.kind === 'summary') {
				const anchor = item.summary.anchorContentNumber;
				placed.push({ unit: { kind: 'summary', number: anchor, items: [item], input: summaryMessage(item.summary, anchor) }, place, at: anchor, before: true });
			} else if (item.kind === 'omission') {
				const anchor = item.omission.anchorContentNumber;
				placed.push({ unit: { kind: 'omission', number: anchor, items: [item], input: omissionInput(item.omission, anchor) }, place, at: anchor, before: true });
			} else if (isIncoming(item)) {
				const input = this.incomingInput(memberId, item, item.kind === 'message' ? messages.get(item.messageId) : undefined);
				placed.push({ unit: { kind: 'incoming', number: item.contentNumber, items: [item], input }, place, at: item.contentNumber, before: false });
			}
			// 记忆变动、删除记录、压缩记录给使用者看，不进上下文。
		}
		for (const [requestId, { items, place }] of requests) {
			const info = requestInfo.get(requestId);
			const foreign = !!info && !!target && (info.provider !== target.provider || info.model !== target.model);
			const { input, number } = requestInput(items, foreign);
			placed.push({ unit: { kind: 'request', requestId, runId: info?.run_id ?? 0, items, number, input }, place, at: items[0]!.contentNumber, before: false });
		}
		const order = (requestId: number | null) => requestId ?? Number.MAX_SAFE_INTEGER;
		placed.sort((left, right) => order(left.place.requestId) - order(right.place.requestId)
			|| Number(left.place.reply) - Number(right.place.reply)
			|| left.at - right.at
			|| Number(right.before) - Number(left.before)
			|| left.unit.items[0]!.itemId - right.unit.items[0]!.itemId);
		return { units: placed.map(entry => entry.unit), messages };
	}

	/** 收到的一条内容在上下文里估算多少 token；不是收到的内容、或已经不在上下文里时是 0。 */
	incomingTokens(viewerMemberId: string, item: TimelineItem): number {
		return isIncoming(item) && item.contextState === 'visible' ? estimateTokens(this.incomingInput(viewerMemberId, item)) : 0;
	}

	/**
	 * 收到的一条内容在上下文里的样子：第一条是只有编号的用户消息（带着时间时写在编号后面），第二条是正文。
	 * 用户直接说的话开头写明来源，消息的来源由说明行带着；图片附件跟在文字中间。
	 */
	private incomingInput(viewerMemberId: string, item: IncomingItem, message?: IMessage): object[] {
		const number = numberMessage(item.contentNumber, item.time?.text);
		if (item.kind !== 'message' && item.kind !== 'user_input') return [number, userMessage(this.incomingText(viewerMemberId, item))];
		const source = item.kind === 'user_input' ? promptText().userInputSource : undefined;
		const parts = item.kind === 'message'
			? this.describer.receivedMessageParts(viewerMemberId, message ?? this.messages.get(item.messageId)!)
			: this.describer.userInputParts(item.input);
		const content = parts.map(part => part.type === 'text' ? { type: 'input_text', text: part.text } : resourceImage(part.resourceId));
		if (source && parts[0]?.type === 'text') content[0] = { type: 'input_text', text: `${source}\n${parts[0].text}` };
		else if (source) content.unshift({ type: 'input_text', text: source });
		return [number, { type: 'message', role: 'user', content }];
	}

	/** 收到的一条内容在上下文里的文字，不含编号。 */
	private incomingText(viewerMemberId: string, item: IncomingItem): string {
		switch (item.kind) {
			case 'message': return this.describer.receivedMessage(viewerMemberId, this.messages.get(item.messageId)!);
			case 'group_event': return this.describer.groupEvent(item.event);
			case 'task_result': return this.describer.taskResult(item.task);
			case 'terminal_event': return this.describer.terminalEvent(item.event);
			case 'external_event': return this.describer.externalEvent(item.external);
			case 'user_input': return this.describer.userInput(item.input);
			case 'reminder': return this.describer.reminder(item.reminder);
			case 'change_notice': return item.notice.text;
			case 'plan': return planNoteText(item.plan.items);
		}
	}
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
		if (!answered.has(callId)) pushResult(callId, promptText().toolNoResult);
	}
	// 有的服务要求工具调用带着思考的明文，别的模型没留下能带回的思考时补一句说明。
	if (foreign && calls.length > 0 && !output.some(item => (item as { type?: unknown }).type === 'reasoning')) output.unshift(plainReasoning(foreignReasoning()));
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

/** 只有内容编号的用户消息：一行编号，带着时间时写在后面。 */
function numberMessage(contentNumber: number, time?: string): object {
	return userMessage(numberLine(contentNumber, time));
}

/** 内容编号这一行。写明「内容编号」，不和内容里的 issue 编号、标签之类混。收到的内容带着时间时写在编号后面。 */
export function numberLine(contentNumber: number, time?: string): string {
	return time === undefined ? promptText().number(contentNumber) : `${promptText().number(contentNumber)} ${time}`;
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
	const keywords = promptText().keywordsLine(summary.keywords);
	return [numberMessage(contentNumber), userMessage(`${promptText().summaryHead(summary.rangeText)}\n${summary.text}${keywords}`)];
}

/** 没放进上下文的内容的说明，时间范围是拿出上下文时写下的，原样用。会唤醒的可能夹在中间还留着，所以写「里有 N 条」。 */
function omissionInput(omission: IOmission, contentNumber: number): object[] {
	return [numberMessage(contentNumber), userMessage(promptText().omission(omission.rangeText, omission.count))];
}

const foreignReasoning = () => promptText().foreignReasoning;

/** 别的模型产生的输出：思考的加密部分只有产生它的模型能解开，只带明文；没有明文时把摘要当作明文，都没有就不带。 */
function foreignOutput(output: IModelOutputItem): object | undefined {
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
