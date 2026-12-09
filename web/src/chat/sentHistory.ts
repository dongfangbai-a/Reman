import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { attachmentResourceUrl, type IDraftAttachment } from './attachments.ts';

/** 随手发过的一句：文字和跟着它发出去的附件。 */
export interface ISentEntry {
	readonly text: string;
	readonly sentAt: number;
	readonly attachments: readonly ISentAttachment[];
}

/** 跟着一条消息发出去的附件。运行时里已经有了，翻出来时直接带上同一个附件 ID，不重新上传。 */
export interface ISentAttachment {
	readonly attachmentId: string;
	readonly name: string;
	readonly size: number;
	readonly image: boolean;
	readonly resourceId: string | undefined;
}

/** 每个输入框留的条数。 */
const MAX_ENTRIES = 30;
/** 超过这么长的消息不记：翻历史是为了重发一句话，不是重发一篇文档；也免得把浏览器里存的东西撑大。 */
const MAX_TEXT_LENGTH = 1000;
/** 留历史的输入框个数，超过时先丢最久没发过消息的。 */
const MAX_KEYS = 100;
/** 全部历史的总字数，超过时从最旧的丢。 */
const MAX_CHARS = 200_000;

/** 没有历史时用同一个空数组，选择器每次返回的引用才不变。 */
export const EMPTY_SENT_ENTRIES: readonly ISentEntry[] = [];

interface ISentHistory {
	/** 按草稿的 key 分开存，新的在前；key 的先后就是最近发过消息的先后，最近的在后。 */
	readonly history: Readonly<Record<string, readonly ISentEntry[]>>;
	record(key: string, entry: ISentEntry): void;
}

/** 测试环境没有 localStorage 时退回一张内存表。 */
const memory = new Map<string, string>();
const memoryStorage = {
	getItem: (name: string) => memory.get(name) ?? null,
	setItem: (name: string, value: string) => void memory.set(name, value),
	removeItem: (name: string) => void memory.delete(name),
};

/**
 * 输入框的发送历史。按草稿的 key 分开：对话按视角和对话、时间线按成员，翻历史时翻不到别的对话的内容。
 * 只记真的送到了运行时的（见 recordSent），只在这个浏览器里有效。
 */
export const useSentHistory = create<ISentHistory>()(persist(
	set => ({
		history: {},
		record: (key, entry) => set(state => {
			const current = state.history[key] ?? [];
			// 连着发同一句（发送失败、放回输入框再发一遍也算）时只留一条，翻历史时不会连着翻出一样的两条。
			const newest = current[0];
			const entries = newest && sameContent(newest, entry)
				? [{ ...newest, sentAt: entry.sentAt }, ...current.slice(1)]
				: [entry, ...current].slice(0, MAX_ENTRIES);
			return { history: trim(withKeyLast(state.history, key, entries)) };
		}),
	}),
	{
		name: 'reman-sent-history',
		storage: createJSONStorage(() => typeof localStorage === 'undefined' ? memoryStorage : localStorage),
		partialize: state => ({ history: state.history }),
	},
));

/**
 * 一条内容真的发出去之后记下来。没有文字的不记：翻出来是个空输入框，没有用；
 * 记不下来（浏览器里存满了之类）也不影响这条消息已经发出，所以不往外抛。
 */
export function recordSent(key: string, outgoing: { readonly text: string; readonly attachments: readonly IDraftAttachment[] }): void {
	const text = outgoing.text.trim();
	if (text === '' || text.length > MAX_TEXT_LENGTH) return;
	try {
		useSentHistory.getState().record(key, { text, sentAt: Date.now(), attachments: sentAttachments(outgoing.attachments) });
	} catch {
		// 历史只是省事的，记不下来就不记。
	}
}

/** 翻出来的附件已经在运行时里了，直接当草稿附件用：状态是已完成，发送时带上同一个附件 ID。 */
export function toDraftAttachments(attachments: readonly ISentAttachment[]): readonly IDraftAttachment[] {
	return attachments.map((item, index) => ({
		// localId 只是这个列表里的局部名字（React key、按 id 改状态都靠它）：同一张附件在同一条消息里出现两次时，
		// 只用 attachmentId 会重名，带上序号才唯一。
		localId: `${item.attachmentId}#${index}`,
		name: item.name,
		size: item.size,
		image: item.image,
		previewUrl: item.image && item.resourceId !== undefined ? attachmentResourceUrl(item.resourceId) : undefined,
		status: 'done',
		progress: 1,
		attachmentId: item.attachmentId,
		resourceId: item.resourceId,
		error: undefined,
	}));
}

function sentAttachments(attachments: readonly IDraftAttachment[]): readonly ISentAttachment[] {
	const kept: ISentAttachment[] = [];
	for (const item of attachments) {
		// 只带已经上传完成的，没有 ID 的发不出去。
		if (item.attachmentId === undefined) continue;
		kept.push({ attachmentId: item.attachmentId, name: item.name, size: item.size, image: item.image, resourceId: item.resourceId });
	}
	return kept;
}

function sameContent(left: ISentEntry, right: ISentEntry): boolean {
	return left.text === right.text
		&& left.attachments.length === right.attachments.length
		&& left.attachments.every((item, index) => item.attachmentId === right.attachments[index]?.attachmentId);
}

/** 把这个输入框挪到最后：它最近发过消息，清得太满时应该最后被丢。 */
function withKeyLast(history: Readonly<Record<string, readonly ISentEntry[]>>, key: string, entries: readonly ISentEntry[]): Record<string, readonly ISentEntry[]> {
	const next: Record<string, readonly ISentEntry[]> = {};
	for (const [name, list] of Object.entries(history)) if (name !== key) next[name] = list;
	next[key] = entries;
	return next;
}

/**
 * 守住上限：输入框个数、每个输入框的条数、全部字数。从最新的一头往回留，超了就丢最旧的。
 * 每次记一条都过一遍，最多 100 个输入框 × 30 条，算下来很快。
 */
function trim(history: Readonly<Record<string, readonly ISentEntry[]>>): Record<string, readonly ISentEntry[]> {
	const names = Object.keys(history).slice(-MAX_KEYS);
	const kept: [string, readonly ISentEntry[]][] = [];
	let budget = MAX_CHARS;
	for (let index = names.length - 1; index >= 0 && budget > 0; index--) {
		const name = names[index]!;
		const entries: ISentEntry[] = [];
		for (const entry of (history[name] ?? []).slice(0, MAX_ENTRIES)) {
			if (entry.text.length > budget) break;
			budget -= entry.text.length;
			entries.push(entry);
		}
		if (entries.length > 0) kept.push([name, entries]);
	}
	const trimmed: Record<string, readonly ISentEntry[]> = {};
	for (const [name, entries] of kept.reverse()) trimmed[name] = entries;
	return trimmed;
}
