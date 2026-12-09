import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

/** 当前标签页里下载过的附件地址；刷新页面保留，关闭标签页清掉。 */
const STORAGE_KEY = 'reman-downloaded-attachments';
/** 只记最近这些条；太早的消息再打开时重新显示成未下载。 */
const MAX_ENTRIES = 200;

function loadDownloaded(): Set<string> {
	try {
		const raw = globalThis.sessionStorage?.getItem(STORAGE_KEY);
		if (!raw) return new Set();
		const value: unknown = JSON.parse(raw);
		return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
	} catch {
		return new Set();
	}
}

let downloaded = loadDownloaded();
const listeners = new Set<() => void>();

function saveDownloaded(): void {
	try {
		globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify([...downloaded]));
	} catch {
		/* 存不下时不影响这次下载，只是刷新后不记得。 */
	}
}

function changed(): void {
	for (const listener of listeners) listener();
}

export function isDownloaded(url: string): boolean {
	return downloaded.has(url);
}

export function markDownloaded(url: string): void {
	const existed = downloaded.has(url);
	downloaded.delete(url);
	downloaded.add(url);
	if (downloaded.size > MAX_ENTRIES) downloaded = new Set([...downloaded].slice(-MAX_ENTRIES));
	saveDownloaded();
	if (!existed) changed();
}

/** 测试用：清掉这个模块记下的所有下载。 */
export function clearDownloaded(): void {
	downloaded = new Set();
	try {
		globalThis.sessionStorage?.removeItem(STORAGE_KEY);
	} catch {
		/* 没有 sessionStorage 时只清内存。 */
	}
	changed();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** 一个地址是否在当前标签页下载过。 */
export function useDownloaded(url: string | undefined): boolean {
	return useSyncExternalStore(subscribe, () => url !== undefined && downloaded.has(url), () => false);
}

export type DownloadState = 'idle' | 'downloading' | 'downloaded' | 'failed';

/**
 * 受控下载：真正取完文件后再交给浏览器保存。
 * 这样下载中能禁用重复点击，成功后才标记「已下载过」，失败也能显示并重试。
 */
export async function downloadFile(url: string, name: string): Promise<void> {
	const response = await fetch(url, { credentials: 'same-origin' });
	if (!response.ok) throw new Error(`下载失败：${response.status}`);
	const blob = await response.blob();
	const objectUrl = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = objectUrl;
	link.download = name;
	link.rel = 'noopener';
	link.style.display = 'none';
	document.body.append(link);
	link.click();
	link.remove();
	// 给浏览器留出开始保存的时间，再释放临时地址。
	window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

/** 点击后至少显示这么久的「下载中…」，本地很快取完时也能看见反馈。 */
const MIN_DOWNLOADING_MS = 180;

/** 一个附件下载按钮的状态和动作；同一地址或本地文件下载过以后持久显示「已下载过」。 */
export function useAttachmentDownload(url: string | undefined, name: string, path?: string): {
	readonly state: DownloadState;
	readonly download: () => void;
} {
	const downloadedUrl = useDownloaded(url);
	const downloadedPath = useDownloaded(path);
	const downloaded = downloadedUrl || downloadedPath;
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const inFlight = useRef(false);
	const mounted = useRef(true);
	const startedAt = useRef(0);
	const finishTimer = useRef<number | undefined>(undefined);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			if (finishTimer.current !== undefined) {
				window.clearTimeout(finishTimer.current);
				finishTimer.current = undefined;
			}
		};
	}, []);

	const state: DownloadState = busy ? 'downloading' : failed ? 'failed' : downloaded ? 'downloaded' : 'idle';
	const finish = (apply: () => void) => {
		const remaining = Math.max(0, MIN_DOWNLOADING_MS - (performance.now() - startedAt.current));
		const done = () => {
			finishTimer.current = undefined;
			if (!mounted.current) return;
			apply();
			inFlight.current = false;
			setBusy(false);
		};
		if (remaining > 0) finishTimer.current = window.setTimeout(done, remaining);
		else done();
	};
	const download = () => {
		if (!url || inFlight.current) return;
		inFlight.current = true;
		startedAt.current = performance.now();
		setFailed(false);
		setBusy(true);
		void downloadFile(url, name)
			.then(() => {
				markDownloaded(url);
				if (path) markDownloaded(path);
				finish(() => undefined);
			})
			.catch(() => finish(() => setFailed(true)));
	};
	return { state, download };
}
