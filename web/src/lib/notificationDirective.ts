import { isRestorablePath } from './lastPath.ts';

/** 桌面壳点击原生通知后带给目标页面的指令，放在 URL 的 __notify 查询参数里（JSON）。 */
export interface INotificationDirective {
	/** 点击后要打开的站内路径；没有时回到该运行时上次的页面。 */
	readonly path?: string;
	/** 打开概况栏（审批通知）。 */
	readonly overview?: boolean;
	/** 打开工作台里的这个终端（接管终端通知）。 */
	readonly terminalId?: string;
}

/** 从地址的查询串里解析通知点击指令；没有、不是 JSON 或字段都不合法时返回 undefined。 */
export function parseNotificationDirective(search: string): INotificationDirective | undefined {
	const raw = new URLSearchParams(search).get('__notify');
	if (!raw) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	const rawPath = record['path'];
	if (rawPath !== undefined && (typeof rawPath !== 'string' || !isRestorablePath(rawPath))) return undefined;
	const path = rawPath;
	const overview = record['overview'] === true;
	const terminalId = typeof record['terminalId'] === 'string' && record['terminalId'] !== '' ? record['terminalId'] : undefined;
	if (!path && !overview && !terminalId) return undefined;
	return {
		...(path ? { path } : {}),
		...(overview ? { overview: true } : {}),
		...(terminalId ? { terminalId } : {}),
	};
}

/**
 * 通知点击后要去的站内路径：有合法 path 用 path，否则用调用方给的回退路径（App 整页加载时用上次停留的页面）。
 * 没有 path 也没有回退时返回 undefined（例如只有 terminalId 的接管通知只打开工作台终端，不跳走）。
 */
export function notificationTargetPath(directive: INotificationDirective, fallbackPath?: string): string | undefined {
	if (directive.path !== undefined && isRestorablePath(directive.path)) return directive.path;
	return fallbackPath;
}
