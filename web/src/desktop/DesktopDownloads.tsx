import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import clsx from 'clsx';
import { Download, Folder } from 'lucide-react';
import { listenDesktopDownloads, useDesktopDownload } from './downloads.ts';
import { isDesktop } from './platform.ts';

const HIDE_DELAY_MS = 8_000;
const LEAVE_DELAY_MS = 1_500;

/** 下载完成后短暂展开文件名；平时只留一个打开下载文件夹的图标。 */
export function DesktopDownloads() {
	const notice = useDesktopDownload();
	const [expanded, setExpanded] = useState(notice !== undefined);
	const hideTimer = useRef<number | undefined>(undefined);
	const hovered = useRef(false);
	const focused = useRef(false);

	useEffect(() => {
		if (!isDesktop()) return;
		let disposed = false;
		let unlisten: (() => void) | undefined;
		void listenDesktopDownloads().then(stop => {
			if (disposed) stop();
			else unlisten = stop;
		}).catch(error => console.error('监听桌面下载失败：', error));
		return () => {
			disposed = true;
			unlisten?.();
		};
	}, []);

	const clearHideTimer = () => {
		if (hideTimer.current !== undefined) {
			window.clearTimeout(hideTimer.current);
			hideTimer.current = undefined;
		}
	};
	const scheduleHide = (delay: number) => {
		clearHideTimer();
		if (hovered.current || focused.current) return;
		hideTimer.current = window.setTimeout(() => setExpanded(false), delay);
	};

	useEffect(() => {
		clearHideTimer();
		if (!notice) {
			hovered.current = false;
			focused.current = false;
			setExpanded(false);
			return;
		}
		setExpanded(true);
		if (notice.state === 'downloading') return;
		scheduleHide(HIDE_DELAY_MS);
		return clearHideTimer;
	}, [notice]);

	const openFolder = () => {
		void invoke('open_downloads_directory').catch(error => console.error('打开下载文件夹失败：', error));
	};
	const openRecent = () => {
		hovered.current = false;
		focused.current = false;
		clearHideTimer();
		setExpanded(false);
		if (!notice?.path) {
			openFolder();
			return;
		}
		void invoke('reveal_download', { path: notice.path }).catch(() => openFolder());
	};
	const activate = () => openRecent();

	const folderTitle = notice ? `打开下载文件夹（最近下载：${notice.name}）` : '打开下载文件夹';
	// WebView2 把 404、403 的响应体也当文件存下来并报成功，所以「已保存」只说存下了，不说内容对不对。
	const label = notice?.state === 'downloading' ? `正在下载 ${notice.name}`
		: notice?.state === 'downloaded' ? `${notice.name} 已保存到下载目录`
			: notice?.state === 'failed' ? '下载失败' : '';
	const failed = notice?.state === 'failed';
	// WebView 的下载事件不给失败原因，这里只写通用说明，不编具体原因。
	const chipTitle = failed
		? '下载失败；再点一次下载按钮可以重试'
		: notice?.state === 'downloaded' && notice.path
			? `${notice.name} 已保存到下载目录，在文件夹中显示`
			: folderTitle;

	return (
		<div className="flex h-full min-w-0 items-center gap-1 pr-1">
			<button
				type="button"
				className="flex h-full w-7 shrink-0 cursor-pointer items-center justify-center text-fg-2 hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent"
				aria-label={folderTitle}
				title={folderTitle}
				onClick={openFolder}
			>
				<Folder size={14} aria-hidden />
			</button>
			{expanded && notice && (
				<button
					type="button"
					className={clsx(
						'download-chip-in group flex h-6 min-w-0 max-w-56 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent',
						failed
							? 'border-danger/40 bg-danger-soft text-danger hover:border-danger'
							: 'border-line bg-raised text-fg-2 hover:border-line-strong hover:bg-line hover:text-fg active:bg-line-strong',
					)}
					aria-label={chipTitle}
					title={chipTitle}
					onClick={activate}
					onMouseEnter={() => {
						hovered.current = true;
						clearHideTimer();
					}}
					onMouseLeave={() => {
						hovered.current = false;
						if (!focused.current && notice.state !== 'downloading') scheduleHide(LEAVE_DELAY_MS);
					}}
					onFocus={() => {
						focused.current = true;
						clearHideTimer();
					}}
					onBlur={() => {
						focused.current = false;
						if (!hovered.current && notice.state !== 'downloading') scheduleHide(LEAVE_DELAY_MS);
					}}
				>
					<Download size={13} aria-hidden className={clsx('shrink-0', notice.state === 'downloading' && 'animate-pulse')} />
					<span className="min-w-0 truncate group-hover:underline group-hover:underline-offset-2">{label}</span>
				</button>
			)}
		</div>
	);
}
