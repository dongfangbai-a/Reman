import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageInForeground, setDesktopWindowFocused, subscribePageInForeground, whenPageInForeground } from './foreground.ts';

/** 换上假的 window/document；用完恢复。 */
function withPage(desktop: boolean, state: { visibilityState: string; hasFocus: boolean }, run: () => void): void {
	const globals = globalThis as { window?: unknown; document?: unknown };
	const previousWindow = globals.window;
	const previousDocument = globals.document;
	globals.window = { isTauri: desktop };
	globals.document = { visibilityState: state.visibilityState, hasFocus: () => state.hasFocus };
	try {
		run();
	} finally {
		globals.window = previousWindow;
		globals.document = previousDocument;
	}
}

test('页面前台状态订阅：桌面壳焦点变化通知，取消订阅后不再通知', () => {
	withPage(true, { visibilityState: 'visible', hasFocus: true }, () => {
		setDesktopWindowFocused(true);
		let calls = 0;
		const unsubscribe = subscribePageInForeground(() => { calls++; });
		setDesktopWindowFocused(false);
		assert.equal(calls, 1);
		setDesktopWindowFocused(false);
		assert.equal(calls, 1);
		unsubscribe();
		setDesktopWindowFocused(true);
		assert.equal(calls, 1);
	});
});

test('页面前台状态订阅：浏览器监听可见性和窗口焦点，取消订阅后移除监听', () => {
	const globals = globalThis as { window?: unknown; document?: unknown };
	const previousWindow = globals.window;
	const previousDocument = globals.document;
	const windowListeners = new Map<string, Set<() => void>>();
	const documentListeners = new Map<string, Set<() => void>>();
	const listen = (map: Map<string, Set<() => void>>) => (type: string, listener: () => void) => {
		const set = map.get(type) ?? new Set();
		set.add(listener);
		map.set(type, set);
	};
	const unlisten = (map: Map<string, Set<() => void>>) => (type: string, listener: () => void) => {
		map.get(type)?.delete(listener);
	};
	const fire = (map: Map<string, Set<() => void>>, type: string) => {
		for (const listener of [...map.get(type) ?? []]) listener();
	};
	globals.window = { isTauri: false, addEventListener: listen(windowListeners), removeEventListener: unlisten(windowListeners) };
	globals.document = { visibilityState: 'visible', hasFocus: () => true, addEventListener: listen(documentListeners), removeEventListener: unlisten(documentListeners) };
	try {
		let calls = 0;
		const unsubscribe = subscribePageInForeground(() => { calls++; });
		assert.equal(windowListeners.get('focus')?.size, 1);
		assert.equal(windowListeners.get('blur')?.size, 1);
		assert.equal(documentListeners.get('visibilitychange')?.size, 1);
		fire(documentListeners, 'visibilitychange');
		fire(windowListeners, 'blur');
		assert.equal(calls, 2);
		unsubscribe();
		assert.equal(windowListeners.get('focus')?.size, 0);
		assert.equal(windowListeners.get('blur')?.size, 0);
		assert.equal(documentListeners.get('visibilitychange')?.size, 0);
		fire(windowListeners, 'focus');
		assert.equal(calls, 2);
	} finally {
		globals.window = previousWindow;
		globals.document = previousDocument;
	}
});

test('页面在不在前台：浏览器看页面可见性和焦点，桌面壳看窗口焦点', () => {
	withPage(false, { visibilityState: 'visible', hasFocus: true }, () => assert.equal(pageInForeground(), true));
	withPage(false, { visibilityState: 'hidden', hasFocus: true }, () => assert.equal(pageInForeground(), false));
	withPage(false, { visibilityState: 'visible', hasFocus: false }, () => assert.equal(pageInForeground(), false));
	// 桌面壳的 WebView2 里 visibilityState 一直是 visible、document.hasFocus() 也不可靠：切到别的应用时靠 Tauri 报的窗口失焦。
	withPage(true, { visibilityState: 'visible', hasFocus: true }, () => {
		setDesktopWindowFocused(true);
		assert.equal(pageInForeground(), true);
		setDesktopWindowFocused(false);
		assert.equal(pageInForeground(), false);
		setDesktopWindowFocused(true);
	});
});

test('等页面回到前台：已经在前台时立刻返回，后台时等到回到前台，中止时放弃', async () => {
	const globals = globalThis as { window?: unknown };
	const previousWindow = globals.window;
	globals.window = { isTauri: true };
	try {
		setDesktopWindowFocused(true);
		await whenPageInForeground();

		setDesktopWindowFocused(false);
		let done = false;
		const pending = whenPageInForeground().then(() => { done = true; });
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.equal(done, false);
		setDesktopWindowFocused(true);
		await pending;
		assert.equal(done, true);

		setDesktopWindowFocused(false);
		const controller = new AbortController();
		const aborted = whenPageInForeground(controller.signal);
		controller.abort();
		await assert.rejects(aborted);
		await assert.rejects(whenPageInForeground(AbortSignal.abort()));
	} finally {
		globals.window = previousWindow;
		setDesktopWindowFocused(true);
	}
});
