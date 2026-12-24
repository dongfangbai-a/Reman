/** 上次停留的站内页面地址；按来源（含端口）存在 localStorage 里，切换运行时后切回来能回到原页面。 */
const STORAGE_KEY = 'reman:last-path';

/** 可以记住/恢复的站内路径：以 / 开头、不是协议相对地址，也不是运行时管理页本身。 */
export function isRestorablePath(value: unknown): value is string {
	if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false;
	if (value === '/runtimes' || value.startsWith('/runtimes?') || value.startsWith('/runtimes#') || value.startsWith('/runtimes/')) return false;
	return true;
}

export function rememberLastPath(path: string): void {
	if (!isRestorablePath(path)) return;
	try {
		localStorage.setItem(STORAGE_KEY, path);
	} catch {
		// 存储不可用（隐私模式、配额等）时只是不记，不影响页面。
	}
}

export function recallLastPath(): string | undefined {
	try {
		const value = localStorage.getItem(STORAGE_KEY);
		return isRestorablePath(value) ? value : undefined;
	} catch {
		return undefined;
	}
}
