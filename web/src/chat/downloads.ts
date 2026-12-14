import { useSyncExternalStore } from 'react';
import { startDownloadLink } from '../desktop/downloads.ts';

/** 当前标签页里点过下载的附件地址；刷新页面保留，关闭标签页清掉。 */
const STORAGE_KEY = 'reman-downloaded-attachments';
/** 只记最近这些条；太早的消息再打开时重新显示成未下载。 */
const MAX_ENTRIES = 200;
/** 同一个文件连点时只下载一份：这段时间内的再次点击不算。 */
const REPEAT_CLICK_MS = 1_000;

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
const lastStarted = new Map<string, number>();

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

/** 记下这个地址点过下载。保存由下载器负责，这里只记「点过」。 */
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
	lastStarted.clear();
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

/** 一个地址是否在当前标签页点过下载。 */
export function useDownloaded(url: string | undefined): boolean {
	return useSyncExternalStore(subscribe, () => url !== undefined && downloaded.has(url), () => false);
}

export type DownloadState = 'idle' | 'downloaded';

/**
 * 保存一个已经取到的文件：交给下载器。
 * 网页不等下载结果；保存到哪、成不成都由下载器处理，桌面端会在标题栏提示。
 */
export function downloadBlob(name: string, blob: Blob): void {
	if (!startOnce(`blob:${name}:${blob.size}:${blob.type}`)) return;
	const objectUrl = URL.createObjectURL(blob);
	startDownloadLink(objectUrl, name);
	// 给下载器留出开始保存的时间，再释放临时地址。
	window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

/** 把相对地址换成绝对地址，交给下载器时和页面同源。 */
function absoluteDownloadUrl(url: string): string {
	try {
		return new URL(url, window.location.href).href;
	} catch {
		return url;
	}
}

/** 同一份文件短时间内只启动一次下载；返回 false 表示这次点击不用再启动。 */
function startOnce(key: string): boolean {
	const now = Date.now();
	// 只留时间窗内的记录，map 不会越用越大。
	for (const [item, at] of lastStarted) if (now - at >= REPEAT_CLICK_MS) lastStarted.delete(item);
	if (lastStarted.has(key)) return false;
	lastStarted.set(key, now);
	return true;
}

/** 下载一个地址：交给下载器，不探测、不等结果；点过就记下来。 */
export function downloadFile(url: string, name: string): void {
	const target = absoluteDownloadUrl(url);
	if (!startOnce(target)) return;
	markDownloaded(url);
	startDownloadLink(target, name);
}

/**
 * 一个下载按钮的状态和动作。
 * 点过之后显示「已下载」：只表示点过（浏览器不等下载结果），不代表保存成功；下载器失败时自己提示，桌面端在标题栏显示。
 * 浏览器里没有兜底：失败时这里照样显示，所以文案和图标都不暗示成功（不用对勾、不用 success 色）。
 */
export function useAttachmentDownload(url: string | undefined, name: string, path?: string): {
	readonly state: DownloadState;
	readonly download: () => void;
} {
	const downloadedUrl = useDownloaded(url);
	const downloadedPath = useDownloaded(path);

	const download = () => {
		if (!url) return;
		downloadFile(url, name);
		if (path) markDownloaded(path);
	};
	return { state: downloadedUrl || downloadedPath ? 'downloaded' : 'idle', download };
}
