/** Tauri 会在所有 webview 里注入 isTauri；浏览器里没有这个标题栏和桌面命令。 */
export function isDesktop(): boolean {
	return (window as unknown as { isTauri?: boolean }).isTauri === true;
}
