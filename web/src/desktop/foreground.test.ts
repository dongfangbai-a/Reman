import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageInForeground, setDesktopWindowFocused } from './foreground.ts';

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
