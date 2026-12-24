import type { IMember } from '../api/types.ts';

export type TimelineMemberCandidate = Pick<IMember, 'type' | 'purged'>;
export type TimelineMemberMap = Readonly<Record<string, string>>;

export function rememberTimelineMember(map: TimelineMemberMap, key: string, memberId: string): TimelineMemberMap {
	if (map[key] === memberId) return map;
	return { ...map, [key]: memberId };
}

export function forgetTimelineMember(map: TimelineMemberMap, key: string): TimelineMemberMap {
	if (!Object.hasOwn(map, key)) return map;
	const next = { ...map };
	delete next[key];
	return next;
}

/**
 * 解析当前对话右侧时间线该显示的成员：保存的成员只在成员表加载后校验，存在、是 AI 且未彻底删除就继续显示；
 * 无效时当次渲染就回退默认成员，并让调用方清掉保存值。成员表还没加载时先保留原值，不把未加载当成失效。
 */
export function resolveTimelineMember(
	stored: string | undefined,
	fallback: string | undefined,
	lookup: (memberId: string) => TimelineMemberCandidate | undefined,
	membersLoaded: boolean,
): { readonly memberId: string | undefined; readonly clearStored: boolean } {
	if (!stored) return { memberId: fallback, clearStored: false };
	if (!membersLoaded) return { memberId: stored, clearStored: false };
	const member = lookup(stored);
	if (member && member.type === 'ai' && !member.purged) return { memberId: stored, clearStored: false };
	return { memberId: fallback, clearStored: true };
}
