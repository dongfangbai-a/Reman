export type DesktopUpdatePhase = 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error';

/** 桌面壳推送的更新状态，对应 Rust 里的 UpdateStatus。 */
export interface IDesktopUpdateStatus {
	readonly phase: DesktopUpdatePhase;
	readonly version: string | null;
	readonly currentVersion: string | null;
	readonly notes: string | null;
	readonly date: string | null;
	readonly downloadedBytes: number;
	readonly totalBytes: number | null;
	readonly file: string | null;
	readonly error: string | null;
}

/** 下载进度；不知道总大小时是 undefined。 */
export function updateProgress(status: IDesktopUpdateStatus | undefined): number | undefined {
	const total = status?.totalBytes;
	if (!total || total <= 0) return undefined;
	return Math.max(0, Math.min(1, (status.downloadedBytes ?? 0) / total));
}

/** 标题栏上的短状态。idle 时没有，不占位置。 */
export function updateStatusLabel(status: IDesktopUpdateStatus | undefined): string | undefined {
	if (!status) return undefined;
	switch (status.phase) {
		case 'checking':
			return '正在检查更新';
		case 'available':
			return status.version ? `有新版本 ${status.version}` : '有新版本';
		case 'downloading': {
			const progress = updateProgress(status);
			return progress === undefined ? '正在下载更新' : `下载 ${Math.round(progress * 100)}%`;
		}
		case 'downloaded':
			return '待重启安装';
		case 'up-to-date':
			return '已是最新';
		case 'error':
			return '更新失败';
		default:
			return undefined;
	}
}

/** 悬停时补上版本、进度或原因。 */
export function updateStatusTitle(status: IDesktopUpdateStatus | undefined): string {
	if (!status) return '更新状态不可用';
	if (status.phase === 'error') return '更新失败，点击查看';
	if (status.phase === 'available') return `版本${status.version ? ` ${status.version}` : ''}，点击查看`;
	if (status.phase === 'downloaded') return `新版本${status.version ? ` ${status.version}` : ''}，重启后安装`;
	if (status.phase === 'downloading') {
		const progress = updateProgress(status);
		return progress === undefined ? '正在下载更新' : `正在下载更新：${Math.round(progress * 100)}%`;
	}
	if (status.phase === 'up-to-date') return '已是最新版本';
	if (status.phase === 'checking') return '正在检查更新';
	return '更新';
}
