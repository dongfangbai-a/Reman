import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { conversationKey, queryKeys } from './keys.ts';
import { backToLatestMessages, jumpToMessage, loadNewerMessages, loadOlderMessages, patchMemberOverview, refreshMessages, setMessagesAtBottom } from './queries.ts';
import type { ConversationTarget } from './types.ts';

function range(from: number, to: number): { messageId: number }[] {
	return Array.from({ length: to - from + 1 }, (_, index) => ({ messageId: from + index }));
}

/** 假的消息接口：server 里是全部消息（按 messageId 升序），按 before、after、around、limit 返回。 */
function mockMessages(t: TestContext, server: { messageId: number }[], hold?: (url: URL) => Promise<void> | undefined): string[] {
	const requests: string[] = [];
	t.mock.method(globalThis, 'fetch', async (path: string) => {
		const url = new URL(path, 'http://runtime');
		requests.push(url.search);
		await hold?.(url);
		const limit = Number(url.searchParams.get('limit'));
		const before = url.searchParams.get('before');
		const after = url.searchParams.get('after');
		const around = url.searchParams.get('around');
		let messages: { messageId: number }[];
		if (around !== null) {
			const index = server.findIndex(message => message.messageId === Number(around));
			const half = Math.floor(limit / 2);
			messages = server.slice(Math.max(0, index - half), index + limit - half);
		} else if (before !== null) {
			messages = server.filter(message => message.messageId < Number(before)).slice(-limit);
		} else if (after !== null) {
			messages = server.filter(message => message.messageId > Number(after)).slice(0, limit);
		} else {
			messages = server.slice(-limit);
		}
		return new Response(JSON.stringify({ messages }));
	});
	return requests;
}

function loadedIds(queryClient: QueryClient, key: readonly unknown[]): number[] {
	return (queryClient.getQueryData(key) as { messages: { messageId: number }[] }).messages.map(message => message.messageId);
}

test('对话开久了：在底部时超过 150 条只留最新的 100 条；不在底部时新来的超过 50 条就不合并，记成后面还有', async t => {
	const queryClient = new QueryClient();
	const target: ConversationTarget = { kind: 'group', groupId: 'G_A' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	let server = Array.from({ length: 140 }, (_, index) => ({ messageId: index + 1 }));
	// 只取最新一页：最后 50 条。
	t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ messages: server.slice(-50) })));
	const window = () => queryClient.getQueryData(key) as { messages: { messageId: number }[]; hasOlder: boolean; hasNewer: boolean };
	queryClient.setQueryData(key, { messages: server, hasOlder: false, hasNewer: false });

	server = [...server, ...Array.from({ length: 20 }, (_, index) => ({ messageId: 141 + index }))];
	queryClient.setQueryData(key, await refreshMessages(queryClient, 'M_A', target));
	assert.deepEqual([window().messages.length, window().messages[0]!.messageId, window().hasOlder], [100, 61, true]);

	setMessagesAtBottom(queryClient, 'M_A', target, false);
	server = [...server, ...Array.from({ length: 30 }, (_, index) => ({ messageId: 161 + index }))];
	queryClient.setQueryData(key, await refreshMessages(queryClient, 'M_A', target));
	assert.deepEqual([window().messages.length, window().hasNewer], [130, false]);
	server = [...server, ...Array.from({ length: 30 }, (_, index) => ({ messageId: 191 + index }))];
	queryClient.setQueryData(key, await refreshMessages(queryClient, 'M_A', target));
	assert.deepEqual([window().messages.length, window().messages.at(-1)!.messageId, window().hasNewer], [130, 190, true]);
});

test('刷新消息：已加载的同一条沿用原来的对象，已经显示的不重画', async t => {
	const queryClient = new QueryClient();
	const target: ConversationTarget = { kind: 'group', groupId: 'G_B' };
	const loaded = [1, 2, 3].map(messageId => ({ messageId }));
	queryClient.setQueryData(queryKeys.messages('M_A', conversationKey('M_A', target)), { messages: loaded, hasOlder: false, hasNewer: false });
	t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ messages: [1, 2, 3, 4].map(messageId => ({ messageId })) })));

	const { messages } = await refreshMessages(queryClient, 'M_A', target);
	assert.deepEqual(messages.map(message => message.messageId), [1, 2, 3, 4]);
	assert.ok(loaded.every((message, index) => messages[index] === message));
});

test('概览补取：新建的补进来，没返回的（彻底删除了）去掉，别的不动', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	queryClient.setQueryData(queryKeys.memberOverview, new Map([['M_A', { memberId: 'M_A' }], ['M_B', { memberId: 'M_B' }]]));
	const unsubscribe = new QueryObserver(queryClient, { queryKey: queryKeys.memberOverview, enabled: false }).subscribe(() => {});
	const requests: string[] = [];
	t.mock.method(globalThis, 'fetch', async (path: string) => {
		requests.push(path);
		return new Response(JSON.stringify({ members: [{ memberId: 'M_C' }] }));
	});

	patchMemberOverview(queryClient, ['M_B', 'M_C']);
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.deepEqual(requests, ['/v1/member-overview?memberIds=M_B,M_C']);
	assert.deepEqual([...queryClient.getQueryData<Map<string, unknown>>(queryKeys.memberOverview)!.keys()], ['M_A', 'M_C']);
	unsubscribe();
});

test('消息翻页晚于整取写回：检测到窗口变了，按新窗口重算游标再取，不拼出旧页', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_C' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 150);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let holdOlder = true;
	const requests = mockMessages(t, server, async url => {
		if (holdOlder && url.searchParams.get('before') === '41') {
			holdOlder = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { messages: range(41, 50), hasOlder: true, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: () => refreshMessages(queryClient, 'M_A', target), enabled: false, staleTime: Infinity, retry: false });
	t.after(observer.subscribe(() => {}));

	const older = loadOlderMessages(queryClient, 'M_A', target);
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 翻页还在取：整取把窗口换成了最新一页（101..150，和原来的 41..50 接不上）。
	await observer.refetch();
	assert.deepEqual(loadedIds(queryClient, key), range(101, 150).map(message => message.messageId));
	release();
	await older;

	assert.deepEqual(requests, ['?limit=50&before=41', '?limit=50', '?limit=50&before=101']);
	assert.deepEqual(loadedIds(queryClient, key), range(51, 150).map(message => message.messageId));
});

test('消息两页翻页同时取：后写回的检测到窗口变了，按新窗口重取，不出现重复页', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_D' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 110);
	const requests = mockMessages(t, server);
	queryClient.setQueryData(key, { messages: range(101, 110), hasOlder: true, hasNewer: false });

	await Promise.all([loadOlderMessages(queryClient, 'M_A', target), loadOlderMessages(queryClient, 'M_A', target)]);

	assert.deepEqual(requests, ['?limit=50&before=101', '?limit=50&before=101', '?limit=50&before=51']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 110).map(message => message.messageId));
});

test('消息回到最新和翻页同时：翻页检测到窗口换成最新一页后不再拼旧页', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_E' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 40);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockMessages(t, server, async url => {
		if (hold && url.searchParams.get('before') === '31') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { messages: range(31, 40), hasOlder: true, hasNewer: false });

	const older = loadOlderMessages(queryClient, 'M_A', target);
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	await backToLatestMessages(queryClient, 'M_A', target);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 40).map(message => message.messageId));
	release();
	await older;

	assert.deepEqual(requests, ['?limit=50&before=31', '?limit=50']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 40).map(message => message.messageId));
	assert.equal((queryClient.getQueryData(key) as { hasOlder: boolean }).hasOlder, false);
});

test('消息往下翻页在途时窗口被换掉：按新窗口重取，接上的是新窗口的后面', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_F' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 10);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockMessages(t, server, async url => {
		if (hold && url.searchParams.get('after') === '3') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { messages: range(1, 3), hasOlder: false, hasNewer: true });

	const newer = loadNewerMessages(queryClient, 'M_A', target);
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 取还在路上，窗口被换成了 3..5（比如又跳了一次）。
	queryClient.setQueryData(key, { messages: range(3, 5), hasOlder: false, hasNewer: true });
	release();
	await newer;

	assert.deepEqual(requests, ['?limit=50&after=3', '?limit=50&after=5']);
	assert.deepEqual(loadedIds(queryClient, key), range(3, 10).map(message => message.messageId));
	assert.equal((queryClient.getQueryData(key) as { hasNewer: boolean }).hasNewer, false);
});

test('消息整取在途时跳到某条消息：整取回来后不把跳到的窗口盖掉', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_G' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 100);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockMessages(t, server, async url => {
		if (hold && url.search === '?limit=50') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { messages: range(51, 100), hasOlder: true, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: () => refreshMessages(queryClient, 'M_A', target), enabled: false, staleTime: Infinity, retry: false });
	t.after(observer.subscribe(() => {}));

	const refetch = observer.refetch();
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	await jumpToMessage(queryClient, 'M_A', target, 20);
	release();
	await refetch;

	assert.deepEqual(requests, ['?limit=50', '?limit=50&around=20']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 44).map(message => message.messageId));
	assert.equal((queryClient.getQueryData(key) as { hasNewer: boolean }).hasNewer, true);
});

test('消息往前翻页重做时最早一条没变：复用已取到的页，只发一次请求', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_H' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 150);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockMessages(t, server, async url => {
		if (hold && url.searchParams.get('before') === '41') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { messages: range(41, 50), hasOlder: true, hasNewer: false });

	const older = loadOlderMessages(queryClient, 'M_A', target);
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 翻页还在取：窗口只在尾部变长，最早一条还是 41。
	queryClient.setQueryData(key, { messages: range(41, 55), hasOlder: true, hasNewer: false });
	release();
	await older;

	assert.deepEqual(requests, ['?limit=50&before=41']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 55).map(message => message.messageId));
	assert.equal((queryClient.getQueryData(key) as { hasOlder: boolean }).hasOlder, false);
});

test('消息往下翻页重做时最后一条没变：复用已取到的页，只发一次请求', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_I' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 10);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockMessages(t, server, async url => {
		if (hold && url.searchParams.get('after') === '3') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { messages: range(1, 3), hasOlder: false, hasNewer: true });

	const newer = loadNewerMessages(queryClient, 'M_A', target);
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 取还在路上：窗口只在头部变短，最后一条还是 3。
	queryClient.setQueryData(key, { messages: range(2, 3), hasOlder: true, hasNewer: true });
	release();
	await newer;

	assert.deepEqual(requests, ['?limit=50&after=3']);
	assert.deepEqual(loadedIds(queryClient, key), range(2, 10).map(message => message.messageId));
	assert.equal((queryClient.getQueryData(key) as { hasNewer: boolean }).hasNewer, false);
});

test('消息整取连续两次都撞上别的写入：把缓存现状交回去，不拿旧结果盖掉', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_J' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 100);
	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const first = new Promise<void>(resolve => releaseFirst = resolve);
	const second = new Promise<void>(resolve => releaseSecond = resolve);
	let holds = 0;
	const requests = mockMessages(t, server, async url => {
		if (url.search !== '?limit=50') return;
		holds += 1;
		if (holds === 1) await first;
		else if (holds === 2) await second;
	});
	queryClient.setQueryData(key, { messages: range(51, 100), hasOlder: true, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: () => refreshMessages(queryClient, 'M_A', target), enabled: false, staleTime: Infinity, retry: false });
	t.after(observer.subscribe(() => {}));

	const refetch = observer.refetch();
	while (requests.length < 1) await new Promise(resolve => setImmediate(resolve));
	// 第一次整取还没回来，窗口被换成了 61..100。
	queryClient.setQueryData(key, { messages: range(61, 100), hasOlder: true, hasNewer: false });
	releaseFirst();
	while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
	// 重算的那次还没回来，窗口又被换成了 71..100。
	queryClient.setQueryData(key, { messages: range(71, 100), hasOlder: true, hasNewer: false });
	releaseSecond();
	await refetch;

	assert.deepEqual(requests, ['?limit=50', '?limit=50']);
	assert.deepEqual(loadedIds(queryClient, key), range(71, 100).map(message => message.messageId));
});

test('消息翻页连续两次都撞上别的写入：保持缓存现状，不把旧结果写进去', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const target: ConversationTarget = { kind: 'group', groupId: 'G_K' };
	const key = queryKeys.messages('M_A', conversationKey('M_A', target));
	const server = range(1, 150);
	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const first = new Promise<void>(resolve => releaseFirst = resolve);
	const second = new Promise<void>(resolve => releaseSecond = resolve);
	const requests = mockMessages(t, server, async url => {
		if (url.searchParams.get('before') === '41') await first;
		else if (url.searchParams.get('before') === '101') await second;
	});
	queryClient.setQueryData(key, { messages: range(41, 50), hasOlder: true, hasNewer: false });

	const older = loadOlderMessages(queryClient, 'M_A', target);
	while (requests.length < 1) await new Promise(resolve => setImmediate(resolve));
	// 第一次取还没回来，窗口被换成 101..150；放行后它按新窗口重取 before=101，又被闸住。
	queryClient.setQueryData(key, { messages: range(101, 150), hasOlder: true, hasNewer: false });
	releaseFirst();
	while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
	// 第二次取还没回来，窗口又被换成 121..150。
	queryClient.setQueryData(key, { messages: range(121, 150), hasOlder: false, hasNewer: false });
	const count = queryClient.getQueryState(key)!.dataUpdateCount;
	releaseSecond();
	await older;

	assert.deepEqual(requests, ['?limit=50&before=41', '?limit=50&before=101']);
	assert.deepEqual(loadedIds(queryClient, key), range(121, 150).map(message => message.messageId));
	assert.equal(queryClient.getQueryState(key)!.dataUpdateCount, count);
});
