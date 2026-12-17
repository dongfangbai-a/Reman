import { useInfiniteQuery, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { api } from './client.ts';
import { conversationKey, queryKeys } from './keys.ts';
import type { ConversationTarget, IConversationSummary, IGroup, IMemberSection, IMessage, IMember, MemberOverview } from './types.ts';

const PAGE_SIZE = 50;
/** 停在底部时，已加载的超过这么多条就去掉最早的，留最新的 KEEP_MESSAGES 条。 */
const TRIM_MESSAGES = 150;
const KEEP_MESSAGES = 100;
/** 离开底部后新来的，接在后面的最多这么多条；再多就记成后面还有。 */
const DETACHED_NEW_MESSAGES = 50;

export function useMembers() {
	return useQuery({
		queryKey: queryKeys.members,
		queryFn: async () => (await api<{ members: IMember[] }>('GET', '/v1/members')).members,
	});
}

/** 成员页每一行要显示的：AI 成员最近的结果、使用者看过没有，真人的未读。图标栏的角标也用它，网页开着就一直在用。 */
export function useMemberOverview() {
	return useQuery({
		queryKey: queryKeys.memberOverview,
		queryFn: async () => new Map((await api<{ members: MemberOverview[] }>('GET', '/v1/member-overview')).members.map(member => [member.memberId, member])),
	});
}

/** 等着补概览的成员：补的请求在路上时来的事件先攒在这里，回来后一次补完。 */
const overviewPending = new Set<string>();
let overviewPatching = false;

/**
 * 只补这几个成员的概览，不重算全部：新建的补进来，补取时没返回的（彻底删除了）去掉。一次只发一个请求，连着来的事件自然合在一起。
 * 整个概览正在取时（第一次打开、重连、成员增删），那次取到的可能早于这个变化，就整个重取。
 */
export function patchMemberOverview(queryClient: QueryClient, memberIds: readonly string[]): void {
	const query = queryClient.getQueryCache().find({ queryKey: queryKeys.memberOverview, exact: true });
	if (!query) return;
	if (query.state.fetchStatus === 'fetching' || query.getObserversCount() === 0 || query.state.data === undefined) {
		void queryClient.invalidateQueries({ queryKey: queryKeys.memberOverview, exact: true });
		return;
	}
	for (const memberId of memberIds) overviewPending.add(memberId);
	if (!overviewPatching) void drainOverview(queryClient);
}

async function drainOverview(queryClient: QueryClient): Promise<void> {
	overviewPatching = true;
	try {
		while (overviewPending.size > 0) {
			const memberIds = [...overviewPending];
			overviewPending.clear();
			const { members } = await api<{ members: MemberOverview[] }>('GET', `/v1/member-overview?memberIds=${memberIds.map(encodeURIComponent).join(',')}`);
			queryClient.setQueryData<Map<string, MemberOverview>>(queryKeys.memberOverview, current => {
				if (!current) return current;
				const next = new Map(current);
				// 没返回的是彻底删除了。
				for (const memberId of memberIds) next.delete(memberId);
				for (const member of members) next.set(member.memberId, member);
				return next;
			});
		}
	} catch {
		// 补取失败时整个重取。
		overviewPending.clear();
		void queryClient.invalidateQueries({ queryKey: queryKeys.memberOverview, exact: true });
	} finally {
		overviewPatching = false;
	}
}

/** 成员页的分组，按先后排。 */
export function useMemberSections() {
	return useQuery({
		queryKey: queryKeys.memberSections,
		queryFn: async () => (await api<{ sections: IMemberSection[] }>('GET', '/v1/member-sections')).sections,
	});
}

export function useGroup(groupId: string | undefined) {
	return useQuery({
		queryKey: queryKeys.group(groupId ?? ''),
		queryFn: async () => (await api<{ group: IGroup }>('GET', `/v1/groups/${groupId}`)).group,
		enabled: groupId !== undefined,
	});
}

const SEARCH_PAGE_SIZE = 20;

/** 视角成员能看到的消息里包含所有关键词的，新的在前；往下翻用 fetchNextPage。 */
export function useMessageSearch(viewerMemberId: string, query: string) {
	return useInfiniteQuery({
		queryKey: queryKeys.messageSearch(viewerMemberId, query),
		queryFn: async ({ pageParam }) => {
			const before = pageParam === undefined ? '' : `&before=${pageParam}`;
			return (await api<{ messages: IMessage[] }>('GET', `/v1/members/${viewerMemberId}/messages/search?q=${encodeURIComponent(query)}&limit=${SEARCH_PAGE_SIZE}${before}`)).messages;
		},
		initialPageParam: undefined as number | undefined,
		getNextPageParam: page => page.length === SEARCH_PAGE_SIZE ? page.at(-1)!.messageId : undefined,
		enabled: query !== '',
		// 搜索结果每次重新搜。
		staleTime: 0,
		gcTime: 30_000,
	});
}

export function useConversations(memberId: string | undefined) {
	return useQuery({
		queryKey: queryKeys.conversations(memberId ?? ''),
		queryFn: async () => (await api<{ conversations: IConversationSummary[] }>('GET', `/v1/members/${memberId}/conversations`)).conversations,
		enabled: memberId !== undefined,
	});
}

/** 一个对话里已经加载的消息（按先后），以及更早、更新的还有没有。 */
interface IMessageWindow {
	readonly messages: readonly IMessage[];
	readonly hasOlder: boolean;
	/** 跳到某条消息后，后面还有没加载的。这时不和最新一页合并，往下滚用 loadNewer 接上。 */
	readonly hasNewer: boolean;
}

/** page 是 before、after 或 around 参数。 */
function messagesPath(viewerMemberId: string, target: ConversationTarget, page = ''): string {
	const id = target.kind === 'direct' ? target.memberId : target.groupId;
	return `/v1/members/${viewerMemberId}/conversations/${target.kind}/${id}/messages?limit=${PAGE_SIZE}${page}`;
}

/**
 * 对话的看法：atBottom 是停在底部跟着看最新的；不在底部时，detachedAfter 是离开底部时已加载的最后一条，之后新来的按 DETACHED_NEW_MESSAGES 限制。
 * 消息列表滚动时记下，列表关掉后留着。没有记过的按停在底部算。按查询的键记。
 */
const messageViews = new Map<string, { readonly atBottom: boolean; readonly detachedAfter: number }>();

function messageViewOf(id: string): { readonly atBottom: boolean; readonly detachedAfter: number } {
	return messageViews.get(id) ?? { atBottom: true, detachedAfter: 0 };
}

/** 消息列表记下自己在不在底部；离开底部时记下已加载的最后一条。回到底部时顺带去掉太早的。 */
export function setMessagesAtBottom(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget, atBottom: boolean): void {
	const key = queryKeys.messages(viewerMemberId, conversationKey(viewerMemberId, target));
	const id = key.join('|');
	const view = messageViewOf(id);
	if (atBottom && !view.atBottom) {
		messageViews.set(id, { atBottom: true, detachedAfter: 0 });
		const current = queryClient.getQueryData<IMessageWindow>(key);
		const next = current && trimmedMessages(current);
		if (next !== current) queryClient.setQueryData(key, next);
	} else if (!atBottom && view.atBottom) {
		messageViews.set(id, { atBottom: false, detachedAfter: queryClient.getQueryData<IMessageWindow>(key)?.messages.at(-1)?.messageId ?? 0 });
	}
}

/** 已加载的超过 TRIM_MESSAGES 条时只留最新的 KEEP_MESSAGES 条。 */
function trimmedMessages(window: IMessageWindow): IMessageWindow {
	return window.messages.length > TRIM_MESSAGES ? { ...window, messages: window.messages.slice(-KEEP_MESSAGES), hasOlder: true } : window;
}

/**
 * 对话的消息。每次刷新取最新的一页，和已加载的合并：接得上就合并，接不上（中间断了）就只留最新一页；在底部时去掉太早的。
 * 不在底部时，离开底部后新来的超过 DETACHED_NEW_MESSAGES 条或者接不上，就不合并，记成后面还有，往下滚时再接上。
 * 更早的消息用 loadOlder 往前翻。
 */
export function useMessages(viewerMemberId: string, target: ConversationTarget) {
	const queryClient = useQueryClient();
	const key = queryKeys.messages(viewerMemberId, conversationKey(viewerMemberId, target));
	const id = key.join('|');
	const query = useQuery({
		queryKey: key,
		queryFn: () => refreshMessages(queryClient, viewerMemberId, target),
	});
	const loadOlder = useCallback(() => loadOlderMessages(queryClient, viewerMemberId, target), [queryClient, id]);
	/** 往下接着取一页；接上的都看过了，离开底部的位置跟着往后挪。 */
	const loadNewer = useCallback(() => loadNewerMessages(queryClient, viewerMemberId, target), [queryClient, id]);
	const jumpTo = useCallback((messageId: number) => jumpToMessage(queryClient, viewerMemberId, target, messageId), [queryClient, id]);
	/** 回到最新：只留最新一页。 */
	const backToLatest = useCallback(() => backToLatestMessages(queryClient, viewerMemberId, target), [queryClient, id]);
	return { ...query, loadOlder, loadNewer, jumpTo, backToLatest };
}

function messageWindowKey(viewerMemberId: string, target: ConversationTarget): readonly unknown[] {
	return queryKeys.messages(viewerMemberId, conversationKey(viewerMemberId, target));
}

/** 消息窗口的写回：读到的那份窗口对象就是版本。缓存里的窗口还是读到的那个时才写；不是就返回 undefined 让调用方按新窗口重做一次。
 * 每次改动都产生新的顶层窗口对象，不原地改 messages；内容没变时 React Query 的结构共享保持原对象，等同于没改。 */
function updateMessageWindow(queryClient: QueryClient, key: readonly unknown[], base: IMessageWindow, build: (window: IMessageWindow) => IMessageWindow): IMessageWindow | undefined {
	if (queryClient.getQueryData<IMessageWindow>(key) !== base) return undefined;
	return queryClient.setQueryData<IMessageWindow>(key, build(base)) ?? undefined;
}

/** 刷新对话的消息，见 useMessages。React Query 在查询完成后会直接覆盖缓存，所以取的期间缓存被别的操作改过时
 * 要按新窗口重算一次，不能把按旧窗口算出的结果交回去。 */
export async function refreshMessages(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget): Promise<IMessageWindow> {
	const key = messageWindowKey(viewerMemberId, target);
	const base = queryClient.getQueryData<IMessageWindow>(key);
	const next = await loadMessageWindow(queryClient, viewerMemberId, target);
	if (queryClient.getQueryData<IMessageWindow>(key) === base) return next;
	// 重算一次；还冲突就把缓存里现在这份交回去（写回同一份，不盖掉别人的修改）。
	const retryBase = queryClient.getQueryData<IMessageWindow>(key);
	const again = await loadMessageWindow(queryClient, viewerMemberId, target);
	if (queryClient.getQueryData<IMessageWindow>(key) === retryBase) return again;
	return queryClient.getQueryData<IMessageWindow>(key) ?? again;
}

async function loadMessageWindow(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget): Promise<IMessageWindow> {
	const key = messageWindowKey(viewerMemberId, target);
	// 正停在跳到的位置：新消息等往下滚时再接上。
	const current = queryClient.getQueryData<IMessageWindow>(key);
	if (current?.hasNewer) return current;
	const latest = (await api<{ messages: IMessage[] }>('GET', messagesPath(viewerMemberId, target))).messages;
	const existing = queryClient.getQueryData<IMessageWindow>(key);
	// 取的期间跳到了某个位置：新消息等往下滚时再接上，不和跳到的窗口合并。
	if (existing?.hasNewer) return existing;
	const fresh = { messages: latest, hasOlder: latest.length === PAGE_SIZE, hasNewer: false };
	if (!existing || existing.messages.length === 0 || latest.length === 0) return fresh;
	const view = messageViewOf(key.join('|'));
	// 最新一页是满的、而且全都比已加载的新：中间可能还有没取到的，接不上。
	const gap = latest.length === PAGE_SIZE && latest[0]!.messageId > existing.messages.at(-1)!.messageId;
	if (view.atBottom) return gap ? fresh : trimmedMessages({ messages: mergeMessages(existing.messages, latest), hasOlder: existing.hasOlder, hasNewer: false });
	const merged = gap ? [] : mergeMessages(existing.messages, latest);
	if (gap || merged.filter(message => message.messageId > view.detachedAfter).length > DETACHED_NEW_MESSAGES) return { ...existing, hasNewer: true };
	return { messages: merged, hasOlder: existing.hasOlder, hasNewer: false };
}

/** 往前取一页更早的，接在已加载的前面。取的期间窗口被别的操作改过就按新窗口重做一次，还冲突就保持现状（下次滚动或事件再取）。 */
export async function loadOlderMessages(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget): Promise<void> {
	const key = messageWindowKey(viewerMemberId, target);
	let cursor: number | undefined;
	let older: IMessage[] | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		const existing = queryClient.getQueryData<IMessageWindow>(key);
		if (!existing?.hasOlder || existing.messages.length === 0) return;
		const before = existing.messages[0]!.messageId;
		// 重做时最早一条没变的话，之前取到的这页还能用。
		if (older === undefined || cursor !== before) {
			cursor = before;
			older = (await api<{ messages: IMessage[] }>('GET', messagesPath(viewerMemberId, target, `&before=${before}`))).messages;
		}
		const page = older;
		const window = updateMessageWindow(queryClient, key, existing, current => ({
			...current, messages: mergeMessages(current.messages, page), hasOlder: page.length === PAGE_SIZE,
		}));
		if (window) return;
	}
}

/** 往下接着取一页；接上的都看过了，离开底部的位置跟着往后挪。取的期间窗口被别的操作改过就按新窗口重做一次。 */
export async function loadNewerMessages(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget): Promise<void> {
	const key = messageWindowKey(viewerMemberId, target);
	let cursor: number | undefined;
	let newer: IMessage[] | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		const existing = queryClient.getQueryData<IMessageWindow>(key);
		if (!existing?.hasNewer || existing.messages.length === 0) return;
		const last = existing.messages.at(-1)!.messageId;
		if (newer === undefined || cursor !== last) {
			cursor = last;
			newer = (await api<{ messages: IMessage[] }>('GET', messagesPath(viewerMemberId, target, `&after=${last}`))).messages;
		}
		const page = newer;
		const window = updateMessageWindow(queryClient, key, existing, current => ({
			...current, messages: mergeMessages(current.messages, page), hasNewer: page.length === PAGE_SIZE,
		}));
		if (!window) continue;
		const id = key.join('|');
		const view = messageViewOf(id);
		if (!view.atBottom) messageViews.set(id, { atBottom: false, detachedAfter: window.messages.at(-1)?.messageId ?? 0 });
		return;
	}
}

/** 跳到某条消息：取它前后各半页，整份换掉窗口。不依赖旧窗口，不用比对。 */
export async function jumpToMessage(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget, messageId: number): Promise<void> {
	const key = messageWindowKey(viewerMemberId, target);
	const around = (await api<{ messages: IMessage[] }>('GET', messagesPath(viewerMemberId, target, `&around=${messageId}`))).messages;
	const index = around.findIndex(message => message.messageId === messageId);
	const before = Math.floor(PAGE_SIZE / 2);
	queryClient.setQueryData<IMessageWindow>(key, { messages: around, hasOlder: index === before, hasNewer: around.length - index === PAGE_SIZE - before });
}

/** 回到最新：和第一次打开一样只取最新一页。取的期间窗口被别的操作改过就再取一次；仍被改过也写下去（使用者明确要回到底部，允许盖掉并发的补取）。 */
export async function backToLatestMessages(queryClient: QueryClient, viewerMemberId: string, target: ConversationTarget): Promise<void> {
	const key = messageWindowKey(viewerMemberId, target);
	const base = queryClient.getQueryData<IMessageWindow>(key);
	let latest = await latestMessageWindow(viewerMemberId, target);
	if (queryClient.getQueryData<IMessageWindow>(key) !== base) latest = await latestMessageWindow(viewerMemberId, target);
	queryClient.setQueryData<IMessageWindow>(key, latest);
}

async function latestMessageWindow(viewerMemberId: string, target: ConversationTarget): Promise<IMessageWindow> {
	const messages = (await api<{ messages: IMessage[] }>('GET', messagesPath(viewerMemberId, target))).messages;
	return { messages, hasOlder: messages.length === PAGE_SIZE, hasNewer: false };
}

/** 合并两段消息。消息发出后不会再变，同一条沿用 left 里已有的对象，已经显示的消息就不重画。 */
function mergeMessages(left: readonly IMessage[], right: readonly IMessage[]): IMessage[] {
	const byId = new Map<number, IMessage>();
	for (const message of [...left, ...right]) {
		if (!byId.has(message.messageId)) byId.set(message.messageId, message);
	}
	return [...byId.values()].sort((a, b) => a.messageId - b.messageId);
}
