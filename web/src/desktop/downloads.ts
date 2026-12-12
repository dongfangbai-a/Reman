import { useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';

export type DesktopDownloadState = 'downloading' | 'downloaded' | 'failed';

/** 标题栏上显示的最近一次下载。网页不靠它判断下载结果，只用来提示和定位文件。 */
export interface IDesktopDownloadNotice {
	readonly name: string;
	readonly state: DesktopDownloadState;
	/** 保存成功后的真实路径；下载中和失败时是 null。 */
	readonly path?: string | null;
}

/** Rust 在 WebView 下载开始、结束时发出的事件载荷；缺的字段序列化成 null。 */
export interface IDesktopDownloadEvent {
	readonly state: DesktopDownloadState;
	readonly name: string;
	readonly path: string | null;
}

let notice: IDesktopDownloadNotice | undefined;
let pending: IDesktopDownloadNotice | undefined;
let publishTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

/** 本地保存很快，先等一小会儿；这期间完成就直接显示最终状态，不闪一帧「正在下载」。 */
const DOWNLOADING_DELAY_MS = 300;

function changed(): void {
	for (const listener of listeners) listener();
}

/** 让 WebView 自己下载一个地址；不要在网页里 fetch 成 Blob。 */
export function startDownloadLink(href: string, name: string): void {
	const link = document.createElement('a');
	link.href = href;
	link.download = name;
	link.rel = 'noopener';
	link.style.display = 'none';
	document.body.append(link);
	link.click();
	link.remove();
}

/** 把 Rust 事件载荷转成标题栏提示；单独导出，测试不用真的挂 Tauri 监听。 */
export function desktopEventToNotice(payload: IDesktopDownloadEvent): IDesktopDownloadNotice {
	return { state: payload.state, name: payload.name, path: payload.path };
}

/** 监听 Rust 在 WebView 下载开始/结束时发出的事件。 */
export function listenDesktopDownloads(): Promise<() => void> {
	return listen<IDesktopDownloadEvent>('desktop-download', event => {
		notifyDesktopDownload(desktopEventToNotice(event.payload));
	});
}

function cancelPending(): void {
	if (publishTimer !== undefined) clearTimeout(publishTimer);
	publishTimer = undefined;
	pending = undefined;
}

export function notifyDesktopDownload(next: IDesktopDownloadNotice): void {
	if (next.state === 'downloading') {
		pending = next;
		if (publishTimer !== undefined) clearTimeout(publishTimer);
		publishTimer = setTimeout(() => {
			publishTimer = undefined;
			const ready = pending;
			pending = undefined;
			if (ready) {
				notice = ready;
				changed();
			}
		}, DOWNLOADING_DELAY_MS);
		return;
	}
	cancelPending();
	notice = next;
	changed();
}

/** 测试用：清掉标题栏上的下载提示。 */
export function clearDesktopDownload(): void {
	cancelPending();
	notice = undefined;
	changed();
}

/** 测试用：读当前已发布的提示，不经过 React。 */
export function currentDesktopDownload(): IDesktopDownloadNotice | undefined {
	return notice;
}

/** 标题栏用的最近一次下载状态；收起文字后仍保留，用来写鼠标提示。 */
export function useDesktopDownload(): IDesktopDownloadNotice | undefined {
	return useSyncExternalStore(
		listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => notice,
		() => undefined,
	);
}
