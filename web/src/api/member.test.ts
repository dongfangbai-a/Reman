import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { queryKeys } from './keys.ts';
import { backToLatestTimeline, fetchTimelineWindow, flushDeltas, loadNewerTimeline, loadOlderTimeline, patchTimeline, queueDelta, setTimelineFollowing, useStreams } from './member.ts';
import type { IMemberActivity, IRunDeltaEvent } from './types.ts';

function delta(requestId: number, attempt: number, kind: IRunDeltaEvent['kind'], text: string): IRunDeltaEvent {
	return { type: 'run.delta', memberId: 'M_A', runId: 1, requestId, attempt, kind, delta: text };
}

test('流式内容：攒着一起写；同一个请求重试了从头接，整理上下文的标记照旧；换了请求重新开始', () => {
	const optimizing = { phase: 'optimizing', since: 100 } as IMemberActivity;
	queueDelta(delta(7, 1, 'reasoning', '先看'), optimizing);
	queueDelta(delta(7, 1, 'reasoning', '旧内容'), optimizing);
	queueDelta(delta(7, 2, 'reasoning', '重来'), undefined);
	assert.equal(useStreams.getState().streams['M_A'], undefined);
	flushDeltas();
	assert.deepEqual(useStreams.getState().streams['M_A'], { runId: 1, requestId: 7, attempt: 2, reasoning: '重来', text: '', hasText: false, hasReasoning: true, optimizingSince: 100 });

	queueDelta(delta(8, 1, 'text', '好'), undefined);
	flushDeltas();
	assert.deepEqual(useStreams.getState().streams['M_A'], { runId: 1, requestId: 8, attempt: 1, reasoning: '', text: '好', hasText: true, hasReasoning: false, optimizingSince: null });
});

test('纯空白不会撑开过程行和正文；显示时保留缩进，换一次尝试时重置', () => {
	const current = () => useStreams.getState().streams['M_A']!;
	queueDelta(delta(9, 1, 'reasoning', '  '), undefined);
	queueDelta(delta(9, 1, 'text', '\n'), undefined);
	flushDeltas();
	assert.equal(current().hasReasoning, false);
	assert.equal(current().hasText, false);
	queueDelta(delta(9, 1, 'reasoning', '摘要'), undefined);
	queueDelta(delta(9, 1, 'text', '回答'), undefined);
	flushDeltas();
	assert.equal(current().hasReasoning, true);
	assert.equal(current().hasText, true);
	assert.equal(current().reasoning, '  摘要');
	assert.equal(current().text, '\n回答');
	queueDelta(delta(9, 2, 'reasoning', '  '), undefined);
	flushDeltas();
	assert.equal(current().hasReasoning, false);
	assert.equal(current().hasText, false);
});

test('时间线补取：新增的只取最后一条之后的；改动的换掉那一段，已加载以前的不管；没人看时只标记失效', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_A');
	let server = [1, 2, 3, 4, 5, 6, 7, 8].map(itemId => ({ itemId, version: 1 }));
	const requests: string[] = [];
	t.mock.method(globalThis, 'fetch', async (path: string) => {
		const url = new URL(path, 'http://runtime');
		requests.push(url.search);
		const after = Number(url.searchParams.get('after'));
		const limit = Number(url.searchParams.get('limit'));
		return new Response(JSON.stringify({ items: server.filter(item => item.itemId > after).slice(0, limit) }));
	});
	queryClient.setQueryData(key, { items: server.slice(2, 6), hasOlder: true, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, enabled: false });
	const unsubscribe = observer.subscribe(() => {});
	const loaded = () => (queryClient.getQueryData(key) as { items: { itemId: number; version: number }[] }).items;

	await patchTimeline(queryClient, 'M_A');
	assert.deepEqual(requests, ['?after=6&limit=500']);
	assert.deepEqual(loaded().map(item => item.itemId), [3, 4, 5, 6, 7, 8]);

	server = server.map(item => [1, 4, 5].includes(item.itemId) ? { ...item, version: 2 } : item);
	const seventh = loaded()[4];
	requests.length = 0;
	await patchTimeline(queryClient, 'M_A', [1, 4, 5]);
	assert.deepEqual(requests, ['?after=3&limit=500']);
	assert.deepEqual(loaded().map(item => `${item.itemId}.${item.version}`), ['3.1', '4.2', '5.2', '6.1', '7.1', '8.1']);
	assert.equal(loaded()[4], seventh);

	requests.length = 0;
	await patchTimeline(queryClient, 'M_A', [1, 2]);
	assert.deepEqual(requests, []);

	unsubscribe();
	await patchTimeline(queryClient, 'M_A');
	assert.deepEqual(requests, []);
	assert.equal(queryClient.getQueryState(key)?.isInvalidated, true);
});

test('时间线开久了：停在底部时超过 45 次运行只留最新的 30 次；翻着历史时新来的最多接上 500 条，再多记成后面还有', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_B');
	// 每次运行两条，运行 r 的条目是 2r-1、2r。
	let server = Array.from({ length: 100 }, (_, index) => ({ itemId: index + 1, runId: Math.floor(index / 2) + 1 }));
	const requests: string[] = [];
	t.mock.method(globalThis, 'fetch', async (path: string) => {
		const url = new URL(path, 'http://runtime');
		requests.push(url.search);
		const after = Number(url.searchParams.get('after'));
		const limit = Number(url.searchParams.get('limit'));
		return new Response(JSON.stringify({ items: server.filter(item => item.itemId > after).slice(0, limit) }));
	});
	queryClient.setQueryData(key, { items: server, hasOlder: false, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, enabled: false });
	t.after(observer.subscribe(() => {}));
	const window = () => queryClient.getQueryData(key) as { items: { itemId: number }[]; hasOlder: boolean; hasNewer: boolean };

	// 第 51 次运行：留下第 22 到 51 次运行。
	server = [...server, { itemId: 101, runId: 51 }, { itemId: 102, runId: 51 }];
	await patchTimeline(queryClient, 'M_B');
	assert.deepEqual([window().items.length, window().items[0]!.itemId, window().hasOlder], [60, 43, true]);

	// 翻着历史：新来 600 条，只接上 500 条，之后不再取。
	setTimelineFollowing(queryClient, 'M_B', false);
	server = [...server, ...Array.from({ length: 600 }, (_, index) => ({ itemId: 103 + index, runId: 52 + index }))];
	await patchTimeline(queryClient, 'M_B');
	assert.deepEqual([window().items.length, window().items.at(-1)!.itemId, window().hasNewer], [560, 602, true]);
	requests.length = 0;
	await patchTimeline(queryClient, 'M_B');
	assert.deepEqual(requests, []);
});

test('时间线补取：前一次还在取时，接着来的几条事件并成一次，改动的和新增的一起补', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_C');
	let server = [1, 2, 3, 4, 5, 6].map(itemId => ({ itemId, version: 1 }));
	const requests: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	t.mock.method(globalThis, 'fetch', async (path: string) => {
		const url = new URL(path, 'http://runtime');
		requests.push(url.search);
		const after = Number(url.searchParams.get('after'));
		const limit = Number(url.searchParams.get('limit'));
		const items = server.filter(item => item.itemId > after).slice(0, limit);
		if (requests.length === 1) await gate;
		return new Response(JSON.stringify({ items }));
	});
	queryClient.setQueryData(key, { items: server.slice(0, 4), hasOlder: false, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, enabled: false });
	t.after(observer.subscribe(() => {}));
	const loaded = () => (queryClient.getQueryData(key) as { items: { itemId: number; version: number }[] }).items;

	const first = patchTimeline(queryClient, 'M_C');
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 第一次正在取 5、6：这时新增了 7、改了 2，来了三条事件。
	server = [...server.map(item => item.itemId === 2 ? { ...item, version: 2 } : item), { itemId: 7, version: 1 }];
	const later = [patchTimeline(queryClient, 'M_C'), patchTimeline(queryClient, 'M_C', [2]), patchTimeline(queryClient, 'M_C')];
	assert.ok(later.every(promise => promise === later[0]));
	release();
	await Promise.all([first, ...later]);
	assert.deepEqual(requests, ['?after=4&limit=500', '?after=1&limit=500', '?after=6&limit=500']);
	assert.deepEqual(loaded().map(item => `${item.itemId}.${item.version}`), ['1.1', '2.2', '3.1', '4.1', '5.1', '6.1', '7.1']);
});

type IItem = { itemId: number; version: number };
const range = (from: number, to: number): IItem[] => Array.from({ length: to - from + 1 }, (_, index) => ({ itemId: from + index, version: 1 }));

/** 假运行时的时间线：回应按调用时的服务端样子算；onRequest 里可以闸住回应或做别的写入。 */
function mockTimeline(t: TestContext, server: { items: IItem[] }, onRequest?: (url: URL) => void | Promise<void>): string[] {
	const requests: string[] = [];
	t.mock.method(globalThis, 'fetch', async (path: string) => {
		const url = new URL(path, 'http://runtime');
		requests.push(url.search);
		const limit = Number(url.searchParams.get('limit') ?? 100);
		const before = url.searchParams.get('before');
		const snapshot = before !== null
			? server.items.filter(item => item.itemId < Number(before)).slice(-limit)
			: server.items.filter(item => item.itemId > Number(url.searchParams.get('after') ?? 0)).slice(0, limit);
		if (onRequest) await onRequest(url);
		return new Response(JSON.stringify({ items: snapshot }));
	});
	return requests;
}

function loadedIds(queryClient: QueryClient, key: readonly unknown[]): number[] {
	return (queryClient.getQueryData(key) as { items: { itemId: number }[] }).items.map(item => item.itemId);
}

test('时间线整取在途时窗口被改过：按新窗口重算，晚到的旧结果不盖掉补上的', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_G');
	const server = { items: range(1, 10) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let holdLatest = true;
	const requests = mockTimeline(t, server, async url => {
		if (holdLatest && url.searchParams.get('before') === String(Number.MAX_SAFE_INTEGER)) {
			holdLatest = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items.slice(3, 8), hasOlder: true, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: () => fetchTimelineWindow(queryClient, 'M_G'), enabled: false, staleTime: Infinity, retry: false });
	t.after(observer.subscribe(() => {}));

	const refetch = observer.refetch();
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 整取还在路上（回应里是 1..10）：这时往前翻页写进了窗口，服务端也多了一条。
	server.items.push({ itemId: 11, version: 1 });
	await loadOlderTimeline(queryClient, 'M_G');
	release();
	await refetch;

	assert.deepEqual(requests, [`?before=${Number.MAX_SAFE_INTEGER}&limit=100`, '?before=4&limit=100', `?before=${Number.MAX_SAFE_INTEGER}&limit=100`]);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 11).map(item => item.itemId));
});

test('时间线翻页晚于整取写回：检测到窗口变了，按新窗口重算游标再取，不拼出重复段', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_H');
	const server = { items: range(1, 150) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let holdOlder = true;
	const requests = mockTimeline(t, server, async url => {
		if (holdOlder && url.searchParams.get('before') === '41') {
			holdOlder = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items.slice(40, 50), hasOlder: true, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: () => fetchTimelineWindow(queryClient, 'M_H'), enabled: false, staleTime: Infinity, retry: false });
	t.after(observer.subscribe(() => {}));

	const older = loadOlderTimeline(queryClient, 'M_H');
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 翻页还在取：整取先把窗口换成了最新一页（51..150）。
	await observer.refetch();
	const afterRefetch = queryClient.getQueryData(key) as { items: IItem[]; hasOlder: boolean };
	assert.deepEqual([afterRefetch.items[0]!.itemId, afterRefetch.items.at(-1)!.itemId, afterRefetch.hasOlder], [51, 150, true]);
	const count = queryClient.getQueryState(key)!.dataUpdateCount;
	release();
	await older;

	assert.deepEqual(requests, ['?before=41&limit=100', `?before=${Number.MAX_SAFE_INTEGER}&limit=100`, '?before=51&limit=100']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 150).map(item => item.itemId));
	assert.equal(queryClient.getQueryState(key)!.dataUpdateCount, count + 1);
});

test('时间线两页翻页同时取：后写回的检测到窗口变了，按新窗口重取，不出现重复页', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_I');
	const server = { items: range(1, 110) };
	const requests = mockTimeline(t, server);
	queryClient.setQueryData(key, { items: server.items.slice(100, 110), hasOlder: true, hasNewer: false });

	await Promise.all([loadOlderTimeline(queryClient, 'M_I'), loadOlderTimeline(queryClient, 'M_I')]);

	assert.deepEqual(requests, ['?before=101&limit=100', '?before=101&limit=100', '?before=1&limit=100']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 110).map(item => item.itemId));
});

test('时间线回到最新和翻页同时：翻页检测到窗口换成最新一页后不再拼旧的 older 页', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_J');
	const server = { items: range(1, 60) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockTimeline(t, server, async url => {
		if (hold && url.searchParams.get('before') === '41') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items.slice(40, 50), hasOlder: true, hasNewer: false });

	const older = loadOlderTimeline(queryClient, 'M_J');
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	await backToLatestTimeline(queryClient, 'M_J');
	assert.deepEqual(loadedIds(queryClient, key), range(1, 60).map(item => item.itemId));
	release();
	await older;

	assert.deepEqual(requests, ['?before=41&limit=100', `?before=${Number.MAX_SAFE_INTEGER}&limit=100`]);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 60).map(item => item.itemId));
	assert.equal((queryClient.getQueryData(key) as { hasOlder: boolean }).hasOlder, false);
});

test('时间线翻页连续两次都撞上别的写入：保持缓存现状，不把旧结果写进去', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_K');
	const server = { items: range(1, 150) };
	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const first = new Promise<void>(resolve => releaseFirst = resolve);
	const second = new Promise<void>(resolve => releaseSecond = resolve);
	const requests = mockTimeline(t, server, async url => {
		if (url.searchParams.get('before') === '41') await first;
		else if (url.searchParams.get('before') === '101') await second;
	});
	queryClient.setQueryData(key, { items: server.items.slice(40, 50), hasOlder: true, hasNewer: false });

	const older = loadOlderTimeline(queryClient, 'M_K');
	while (requests.length < 1) await new Promise(resolve => setImmediate(resolve));
	// 第一次取还没回来，窗口被换成 101..150；放行后它按新窗口重取 before=101，又被闸住。
	queryClient.setQueryData(key, { items: server.items.slice(100, 150), hasOlder: true, hasNewer: false });
	releaseFirst();
	while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
	// 第二次取还没回来，窗口又被换成 121..150。
	queryClient.setQueryData(key, { items: server.items.slice(120, 150), hasOlder: false, hasNewer: false });
	const count = queryClient.getQueryState(key)!.dataUpdateCount;
	releaseSecond();
	await older;

	assert.deepEqual(requests, ['?before=41&limit=100', '?before=101&limit=100']);
	assert.deepEqual(loadedIds(queryClient, key), range(121, 150).map(item => item.itemId));
	assert.equal(queryClient.getQueryState(key)!.dataUpdateCount, count);
});

test('时间线往下翻页在途时窗口被换掉：按新窗口重取，接上的是新窗口的后面', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_N');
	const server = { items: range(1, 10) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockTimeline(t, server, async url => {
		if (hold && url.searchParams.get('after') === '3') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items.slice(0, 3), hasOlder: false, hasNewer: true });
	setTimelineFollowing(queryClient, 'M_N', false);

	const newer = loadNewerTimeline(queryClient, 'M_N');
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 取 4..10 的请求还没回来，窗口被换成 1..5（后面还有）。
	queryClient.setQueryData(key, { items: server.items.slice(0, 5), hasOlder: false, hasNewer: true });
	release();
	await newer;

	assert.deepEqual(requests, ['?after=3&limit=100', '?after=5&limit=100']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 10).map(item => item.itemId));
	assert.equal((queryClient.getQueryData(key) as { hasNewer: boolean }).hasNewer, false);
});

test('时间线补取在途时窗口被换掉：按新窗口重做，不把旧窗口的补取拼上去', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_L');
	const server = { items: range(1, 8) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockTimeline(t, server, async url => {
		if (hold && url.searchParams.get('after') === '5') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items.slice(0, 5), hasOlder: false, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, enabled: false });
	t.after(observer.subscribe(() => {}));

	const patch = patchTimeline(queryClient, 'M_L');
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 取 6..8 的补取还没回来，窗口被换成了 5..8。
	queryClient.setQueryData(key, { items: server.items.slice(4, 8), hasOlder: true, hasNewer: false });
	release();
	await patch;

	assert.deepEqual(requests, ['?after=5&limit=500', '?after=8&limit=500']);
	assert.deepEqual(loadedIds(queryClient, key), range(5, 8).map(item => item.itemId));
});

test('时间线翻页在途时窗口只在尾部变长：游标没变，复用取到的页，新来的尾部保留', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_O');
	const server = { items: range(1, 10) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockTimeline(t, server, async url => {
		if (hold && url.searchParams.get('before') === '5') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items.slice(4, 8), hasOlder: true, hasNewer: false });

	const older = loadOlderTimeline(queryClient, 'M_O');
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 取 1..4 的请求还没回来，窗口尾部新来了一条 9，最早一条还是 5。
	queryClient.setQueryData(key, { items: [...server.items.slice(4, 8), server.items[8]!], hasOlder: true, hasNewer: false });
	release();
	await older;

	assert.deepEqual(requests, ['?before=5&limit=100']);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 9).map(item => item.itemId));
});

test('时间线补取改动的条目在途时窗口被换掉：按新窗口重取那一段再换', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_Q');
	const server = { items: range(1, 8) };
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	let hold = true;
	const requests = mockTimeline(t, server, async url => {
		if (hold && url.searchParams.get('after') === '2') {
			hold = false;
			await gate;
		}
	});
	queryClient.setQueryData(key, { items: server.items, hasOlder: false, hasNewer: false });
	const observer = new QueryObserver(queryClient, { queryKey: key, enabled: false });
	t.after(observer.subscribe(() => {}));

	const patch = patchTimeline(queryClient, 'M_Q', [3]);
	while (requests.length === 0) await new Promise(resolve => setImmediate(resolve));
	// 取 3..8 的请求还没回来：3 改成了第二版，还多了一条 9，窗口已经换成新的样子。
	server.items = server.items.map(item => item.itemId === 3 ? { ...item, version: 2 } : item).concat({ itemId: 9, version: 1 });
	queryClient.setQueryData(key, { items: [...server.items], hasOlder: false, hasNewer: false });
	release();
	await patch;

	assert.deepEqual(requests, ['?after=2&limit=500', '?after=2&limit=500']);
	const items = (queryClient.getQueryData(key) as { items: IItem[] }).items;
	assert.deepEqual(items.map(item => item.itemId), range(1, 9).map(item => item.itemId));
	assert.equal(items.find(item => item.itemId === 3)!.version, 2);
});

test('时间线回到最新取得期间又被改过：再取一次，仍被改过也写下去', async t => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const key = queryKeys.timeline('M_P');
	const server = { items: range(1, 10) };
	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const first = new Promise<void>(resolve => releaseFirst = resolve);
	const second = new Promise<void>(resolve => releaseSecond = resolve);
	let count = 0;
	const requests = mockTimeline(t, server, async url => {
		if (url.searchParams.get('before') !== String(Number.MAX_SAFE_INTEGER)) return;
		count++;
		if (count === 1) await first;
		else if (count === 2) await second;
	});
	queryClient.setQueryData(key, { items: server.items.slice(4, 8), hasOlder: true, hasNewer: false });

	const back = backToLatestTimeline(queryClient, 'M_P');
	while (requests.length < 1) await new Promise(resolve => setImmediate(resolve));
	// 第一次取的期间窗口被改过；服务端也多了一条 11。
	queryClient.setQueryData(key, { items: server.items.slice(2, 6), hasOlder: true, hasNewer: false });
	server.items.push({ itemId: 11, version: 1 });
	releaseFirst();
	while (requests.length < 2) await new Promise(resolve => setImmediate(resolve));
	// 第二次取的期间窗口又被改过：仍然写下第二次取到的最新一页。
	queryClient.setQueryData(key, { items: server.items.slice(6, 10), hasOlder: true, hasNewer: false });
	releaseSecond();
	await back;

	assert.deepEqual(requests, [`?before=${Number.MAX_SAFE_INTEGER}&limit=100`, `?before=${Number.MAX_SAFE_INTEGER}&limit=100`]);
	assert.deepEqual(loadedIds(queryClient, key), range(1, 11).map(item => item.itemId));
});
