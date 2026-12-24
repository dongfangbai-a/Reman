import type { Page } from './panes.ts';

/** 视角页里的具体对话地址（不含查询参数），不是视角首页。 */
export function isPerspectiveConversationPath(pathname: string): boolean {
	return /^\/as\/[^/]+\/(?:direct|group)\/[^/]+$/.test(pathname);
}

/** 视角页地址里的视角成员 ID；不是视角页地址时是 undefined。 */
export function perspectiveIdFromPath(pathname: string): string | undefined {
	return /^\/as\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
}

export interface IRememberedTimeline {
	readonly pathname: string;
	readonly open: boolean;
}

/**
 * 离开视角页去成员页时记下当前对话和是否开着时间线；只有覆盖布局（时间线会盖住中间）才记，停靠布局不关也不记。
 * 其它导航不记。
 */
export function rememberTimelineForMembers(
	fromPage: Page,
	toPage: Page,
	fromPathname: string,
	timelineOpen: boolean,
	covered: boolean,
): IRememberedTimeline | undefined {
	if (!covered || !timelineOpen || fromPage !== 'perspective' || toPage !== 'members' || !isPerspectiveConversationPath(fromPathname)) return undefined;
	return { pathname: fromPathname, open: true };
}

/**
 * 停在非视角页（如成员页刷新）时残留的 timelineOpen：只在现在的覆盖布局下、带着它会盖住中间时收掉；
 * 停靠布局不清，之后进视角页时间线仍保持打开。
 */
export function residualTimelineToClear(page: Page, timelineOpen: boolean, perspectiveTimelineCovers: boolean): boolean {
	return page !== 'perspective' && timelineOpen && perspectiveTimelineCovers;
}

/**
 * 从成员页回到视角页时，只有回到离开时的同一视角同一对话、当时时间线开着，且目标视角没有未读需要露出来、
 * 离开期间也没有打开工作台或概况时，才恢复时间线。视角页内换对话、换视角、回视角首页、从设置页回来等都不恢复。
 */
export function restoreTimelineOnNavigate(
	fromPage: Page,
	toPage: Page,
	toPathname: string,
	remembered: IRememberedTimeline | undefined,
	unreadDestination: boolean,
	otherPanelOpen = false,
): boolean {
	if (fromPage !== 'members' || toPage !== 'perspective' || unreadDestination || otherPanelOpen || !remembered?.open) return false;
	return isPerspectiveConversationPath(toPathname) && remembered.pathname === toPathname;
}

export interface IRevealPreferences {
	readonly timelineOpen: boolean;
	readonly workbenchOpen: boolean;
	readonly overviewOpen: boolean;
	readonly workbenchMaximized: boolean;
}

export interface IRevealNavigation {
	readonly fromPage: Page;
	readonly toPage: Page;
	readonly fromPathname: string;
	readonly toPathname: string;
	readonly preferences: IRevealPreferences;
	readonly remembered: IRememberedTimeline | undefined;
	readonly unreadDestination: boolean;
	/** 现在的栏和窗口宽度下，from 或 to 页盖在中间上（coversCenter）。停靠布局是 false。 */
	readonly covered: boolean;
}

export interface IRevealNavigationResult {
	readonly remembered: IRememberedTimeline | undefined;
	readonly change: Partial<IRevealPreferences> | undefined;
}

const CLOSE_ALL: Partial<IRevealPreferences> = { workbenchOpen: false, timelineOpen: false, overviewOpen: false, workbenchMaximized: false };

/**
 * 跳转时给各栏安排的新状态。规则：
 * - 覆盖布局才有「收起盖住中间的功能区」：视角页去成员页时若盖着，记下打开的时间线和对话、全部收起；回到同一对话且在成员页期间
 *   没开工作台/概况、目标也没有未读时，再恢复时间线。停靠布局保持原逻辑：不关、不记、不恢复。
 * - 其它跳转保持原来的收起规则；成员页内部导航不覆盖离开时记下的时间线，但开了工作台或概况就不再恢复。
 */
export function planRevealNavigation(input: IRevealNavigation): IRevealNavigationResult {
	const { fromPage, toPage, fromPathname, toPathname, preferences, remembered, unreadDestination, covered } = input;
	if (fromPage === 'perspective' && toPage === 'members') {
		if (!covered) return { remembered: undefined, change: preferences.workbenchMaximized ? { workbenchMaximized: false } : undefined };
		return {
			remembered: rememberTimelineForMembers(fromPage, toPage, fromPathname, preferences.timelineOpen, true),
			change: { ...CLOSE_ALL },
		};
	}
	if (fromPage === 'members' && toPage === 'perspective') {
		const restore = restoreTimelineOnNavigate(fromPage, toPage, toPathname, remembered, unreadDestination, preferences.workbenchOpen || preferences.overviewOpen);
		if (restore) return { remembered: undefined, change: { timelineOpen: true, ...(preferences.workbenchMaximized ? { workbenchMaximized: false } : {}) } };
		if (covered) return { remembered: undefined, change: { ...CLOSE_ALL } };
		return { remembered: undefined, change: preferences.workbenchMaximized ? { workbenchMaximized: false } : undefined };
	}
	const keepRemembered = fromPage === 'members' && toPage === 'members' && !preferences.workbenchOpen && !preferences.overviewOpen;
	const nextRemembered = keepRemembered ? remembered : undefined;
	if (covered) return { remembered: nextRemembered, change: { ...CLOSE_ALL } };
	return { remembered: nextRemembered, change: preferences.workbenchMaximized ? { workbenchMaximized: false } : undefined };
}
