import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient, QueryObserver, onlineManager, type QueryFunctionContext } from '@tanstack/react-query';
import { setDesktopWindowFocused } from '../desktop/foreground.ts';
import type { IUsageOverview } from './types.ts';
import { cancelUsageOverview, USAGE_OVERVIEW_POLL_MS, usageOverviewQueryOptions } from './usage.ts';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const globals = globalThis as { window?: unknown };

/** 当作桌面壳：页面在不在前台只看 setDesktopWindowFocused，不读浏览器的 document。 */
async function withDesktopShell(run: () => Promise<void>): Promise<void> {
	const previous = globals.window;
	globals.window = { isTauri: true };
	try {
		await run();
	} finally {
		globals.window = previous;
		setDesktopWindowFocused(true);
	}
}

function queryFnOf(options: ReturnType<typeof usageOverviewQueryOptions>) {
	const { queryFn } = options;
	assert.equal(typeof queryFn, 'function');
	if (typeof queryFn !== 'function') throw new Error('queryFn 应该是函数');
	return queryFn;
}

function context(client: QueryClient, queryKey: readonly unknown[], signal = new AbortController().signal): QueryFunctionContext {
	return { client, queryKey, signal, meta: undefined };
}

test('用量看板查询选项：只在前台启用，60 秒轮询且后台和窗口焦点不触发，失败不自动重试', () => {
	const active = usageOverviewQueryOptions('7d', 'America/Chicago', 'auto', true);
	assert.deepEqual(active.queryKey, ['usage', 'overview', '7d', 'America/Chicago', 'auto']);
	assert.equal(active.staleTime, 60_000);
	assert.equal(active.enabled, true);
	assert.equal(active.refetchInterval, 60_000);
	assert.equal(active.refetchIntervalInBackground, false);
	assert.equal(active.refetchOnWindowFocus, false);
	assert.equal(active.retry, false);
	assert.equal(USAGE_OVERVIEW_POLL_MS, 60_000);

	const inactive = usageOverviewQueryOptions('all', 'UTC', 'auto', false);
	assert.equal(inactive.enabled, false);
	assert.equal(inactive.refetchInterval, false);
});

test('用量看板查询：参数正确编码，返回 usage 字段', async () => {
	const originalFetch = globalThis.fetch;
	let seenUrl = '';
	let seenMethod = '';
	globalThis.fetch = async (input, init) => {
		seenUrl = String(input);
		seenMethod = init?.method ?? '';
		return new Response(JSON.stringify({ usage: { range: '7d', timeZone: 'Asia/Kolkata' } }), { status: 200 });
	};
	try {
		await withDesktopShell(async () => {
			const client = new QueryClient();
			const options = usageOverviewQueryOptions('7d', 'Asia/Kolkata', 'auto', true);
			const data = await queryFnOf(options)(context(client, options.queryKey));
			assert.equal(seenMethod, 'GET');
			assert.equal(seenUrl, '/v1/usage/overview?range=7d&timeZone=Asia%2FKolkata&granularity=auto');
			assert.equal(data.timeZone, 'Asia/Kolkata');
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('用量看板查询：页面在后台时不发请求，回到前台才发；请求被取消时放弃', async () => {
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = async () => {
		calls++;
		return new Response(JSON.stringify({ usage: { range: '7d' } }));
	};
	try {
		await withDesktopShell(async () => {
			const client = new QueryClient();
			const options = usageOverviewQueryOptions('7d', 'UTC', 'auto', true);
			const queryFn = queryFnOf(options);

			setDesktopWindowFocused(false);
			const pending = queryFn(context(client, options.queryKey));
			await tick();
			assert.equal(calls, 0);
			setDesktopWindowFocused(true);
			await pending;
			assert.equal(calls, 1);

			setDesktopWindowFocused(false);
			const controller = new AbortController();
			const cancelled = queryFn(context(client, options.queryKey, controller.signal));
			controller.abort();
			await assert.rejects(cancelled);
			assert.equal(calls, 1);
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('用量看板查询：失败后不自动重试；取消后回到取消前的状态', async () => {
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = async () => {
		calls++;
		throw new TypeError('network down');
	};
	try {
		await withDesktopShell(async () => {
			const client = new QueryClient();
			const options = usageOverviewQueryOptions('30d', 'UTC', 'auto', true);
			const observer = new QueryObserver<IUsageOverview, Error, IUsageOverview, IUsageOverview, readonly unknown[]>(client, options);
			const unsubscribe = observer.subscribe(() => undefined);
			// refetch 默认不把错误抛给调用方，throwOnError 才抛。
			await assert.rejects(observer.refetch({ throwOnError: true }));
			assert.equal(calls, 1);
			assert.equal(observer.getCurrentResult().isError, true);

			// 重试的请求一直不返回，直到被取消。
			globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
			});
			const pending = observer.refetch({ throwOnError: true });
			await tick();
			assert.equal(observer.getCurrentResult().isFetching, true);
			cancelUsageOverview(client, '30d', 'UTC', 'auto');
			await assert.rejects(pending);
			assert.equal(observer.getCurrentResult().isFetching, false);
			assert.equal(observer.getCurrentResult().isError, true);
			unsubscribe();
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('用量看板查询：断网时切到后台，恢复联网后不发请求，回到前台才发', async () => {
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = async () => {
		calls++;
		return new Response(JSON.stringify({ usage: { range: '30d' } }));
	};
	try {
		await withDesktopShell(async () => {
			const client = new QueryClient();
			const options = (active: boolean) => usageOverviewQueryOptions('30d', 'UTC', 'auto', active);
			// 先停用再订阅，免得订阅时就在线取了一次。
			const observer = new QueryObserver<IUsageOverview, Error, IUsageOverview, IUsageOverview, readonly unknown[]>(client, options(false));
			const unsubscribe = observer.subscribe(() => undefined);

			onlineManager.setOnline(false);
			observer.setOptions(options(true));
			await tick();
			assert.equal(observer.getCurrentResult().isPaused, true);
			assert.equal(calls, 0);

			// 页面切到后台：查询停用并取消（组件里的 effect）。
			setDesktopWindowFocused(false);
			observer.setOptions(options(false));
			cancelUsageOverview(client, '30d', 'UTC', 'auto');
			onlineManager.setOnline(true);
			await tick();
			assert.equal(calls, 0);

			// 回到前台：重新启用，缓存过期就再取一次。
			setDesktopWindowFocused(true);
			observer.setOptions(options(true));
			await tick();
			assert.equal(calls, 1);
			unsubscribe();
		});
	} finally {
		onlineManager.setOnline(true);
		globalThis.fetch = originalFetch;
	}
});
