import { create } from 'zustand';
import { useOptionalPerspective } from '../perspective/perspective.tsx';
import { usePreferences } from '../stores.ts';

/** 成员相关的弹窗，各页都能打开：成员设置、新建 AI 成员、新建真人、新建分组（可以顺便把选中的成员加进去）。 */
export type MemberDialog =
	| { readonly kind: 'settings'; readonly memberId: string }
	| {
		readonly kind: 'newAi';
		/** 从路径分组的菜单打开时预填的工作目录；不给时用运行时分配的默认目录。填了照样可以改。 */
		readonly directory?: string;
		/** 以此成员为模板新建：表单预填它的配置（名字留空，由推荐名字填）。 */
		readonly templateMemberId?: string;
		/** 成员建好之后调用（新建失败时不会调）：从分组的菜单打开时用来把成员移进那个分组。 */
		readonly onCreated?: (memberId: string) => Promise<void> | void;
	}
	| { readonly kind: 'newHuman' }
	| { readonly kind: 'newSection'; readonly addMemberIds?: readonly string[] };

export const useMemberDialog = create<{ dialog: MemberDialog | undefined }>(() => ({ dialog: undefined }));

export function openMemberDialog(dialog: MemberDialog | undefined): void {
	// 再打开一次新建 AI 成员时清掉上一次的提示，免得把旧的「没能移入分组」当成这一次的。
	if (dialog?.kind === 'newAi') clearNotice();
	useMemberDialog.setState({ dialog });
}

/**
 * 页面顶部的提示条，只有在内存里：操作没做成、但用户需要知道的事。
 * 放在这里而不是列表里，是因为建好成员后会跳到那个成员的页面，手机上列表这时已经卸载，提示放在列表里就看不到了。
 */
export const useNotice = create<{ text: string | undefined }>(() => ({ text: undefined }));

export function showNotice(text: string): void {
	useNotice.setState({ text });
}

export function clearNotice(): void {
	useNotice.setState({ text: undefined });
}

/**
 * 功能区要知道的，只在内存里：
 * - center：成员页中间正在看的成员，概况栏把它的待处理排在前面、显示它的计划；
 * - conversationTimeline：视角页里时间线一栏该显示的成员，由打开的对话决定。
 */
export const useFocus = create<{ center: string | undefined; conversationTimeline: string | undefined }>(() => ({ center: undefined, conversationTimeline: undefined }));

/**
 * 视角页里时间线一栏显示的成员：打开的对话决定显示谁（私聊的 AI 对方、群聊里点过的成员）；没有时，AI 视角显示它自己的。
 * 不在视角页时是 undefined。时间线一栏关着时也照样算，用的地方自己看开没开。
 */
export function useTimelineColumnMember(): string | undefined {
	const perspective = useOptionalPerspective();
	const conversationTimeline = useFocus(state => state.conversationTimeline);
	return conversationTimeline ?? (perspective?.type === 'ai' ? perspective.memberId : undefined);
}

/** 打开时间线一栏（视角页），换掉工作台。 */
export function openTimelineColumn(): void {
	usePreferences.getState().set({ timelineOpen: true, workbenchOpen: false, workbenchMaximized: false });
}
