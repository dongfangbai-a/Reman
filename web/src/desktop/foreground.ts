import { getCurrentWindow } from '@tauri-apps/api/window';
import { isDesktop } from './platform.ts';

/** 桌面壳里窗口当前有没有焦点；启动时窗口是聚焦的，随后由 watchDesktopWindowFocus 用 Tauri 的窗口焦点更新。 */
let focused = true;
const foregroundListeners = new Set<() => void>();
let browserListening = false;

function notifyForeground(): void {
	for (const listener of [...foregroundListeners]) listener();
}

/** 浏览器里页面可见性或窗口焦点变了，通知订阅者。 */
function onBrowserForegroundChange(): void {
	notifyForeground();
}

function startBrowserForegroundWatch(): void {
	if (browserListening) return;
	if (typeof window === 'undefined' || typeof document === 'undefined') return;
	if (typeof window.addEventListener !== 'function' || typeof document.addEventListener !== 'function') return;
	window.addEventListener('focus', onBrowserForegroundChange);
	window.addEventListener('blur', onBrowserForegroundChange);
	document.addEventListener('visibilitychange', onBrowserForegroundChange);
	browserListening = true;
}

function stopBrowserForegroundWatch(): void {
	if (!browserListening) return;
	if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
		window.removeEventListener('focus', onBrowserForegroundChange);
		window.removeEventListener('blur', onBrowserForegroundChange);
	}
	if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
		document.removeEventListener('visibilitychange', onBrowserForegroundChange);
	}
	browserListening = false;
}

/** 桌面壳里窗口焦点变了：切到别的应用、最小化、从托盘弹回来都会触发 Tauri 的 onFocusChanged。 */
export function setDesktopWindowFocused(value: boolean): void {
	if (focused === value) return;
	focused = value;
	notifyForeground();
}

/** 订阅页面前台状态变化；浏览器监听可见性和窗口焦点，桌面壳由 Tauri 的窗口焦点通知。 */
export function subscribePageInForeground(listener: () => void): () => void {
	foregroundListeners.add(listener);
	if (!isDesktop()) startBrowserForegroundWatch();
	return () => {
		foregroundListeners.delete(listener);
		if (foregroundListeners.size === 0) stopBrowserForegroundWatch();
	};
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

/** 等到页面回到前台再继续（已经在前台时立刻返回）；signal 中止时放弃。 */
export function whenPageInForeground(signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	if (pageInForeground()) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const finish = () => {
			unsubscribe();
			signal?.removeEventListener('abort', onAbort);
		};
		const onAbort = () => {
			finish();
			reject(signal!.reason);
		};
		const unsubscribe = subscribePageInForeground(() => {
			if (!pageInForeground()) return;
			finish();
			resolve();
		});
		signal?.addEventListener('abort', onAbort);
	});
}
