import { getCurrentWindow } from '@tauri-apps/api/window';
import { isDesktop } from './platform.ts';

/** 桌面壳里窗口当前有没有焦点；启动时窗口是聚焦的，随后由 watchDesktopWindowFocus 用 Tauri 的窗口焦点更新。 */
let focused = true;

/** 桌面壳里窗口焦点变了：切到别的应用、最小化、从托盘弹回来都会触发 Tauri 的 onFocusChanged。 */
export function setDesktopWindowFocused(value: boolean): void {
	focused = value;
}

/**
 * 桌面壳启动时调用一次：跟踪窗口焦点。WebView2 在 Windows 上 document.visibilityState 一直是 visible
 * （切到别的应用、最小化都不变），所以桌面壳里「页面在不在前台」改看 Tauri 报的窗口焦点。
 */
export function watchDesktopWindowFocus(): void {
	if (!isDesktop()) return;
	const appWindow = getCurrentWindow();
	void appWindow.isFocused().then(setDesktopWindowFocused, () => undefined);
	void appWindow.onFocusChanged(({ payload }) => setDesktopWindowFocused(payload)).catch(() => undefined);
}

/** 页面在不在前台：浏览器里看页面可见性和焦点；桌面壳里看窗口焦点。 */
export function pageInForeground(): boolean {
	if (isDesktop()) return focused;
	return document.visibilityState === 'visible' && document.hasFocus();
}

/** 把桌面壳窗口带到最前面：系统通知被点开时用，窗口可能被别的应用挡着、最小化或缩在托盘里。 */
export function showDesktopWindow(): void {
	if (!isDesktop()) return;
	const appWindow = getCurrentWindow();
	void (async () => {
		await appWindow.show();
		await appWindow.unminimize();
		await appWindow.setFocus();
	})().catch(error => console.error('显示窗口失败：', error));
}
