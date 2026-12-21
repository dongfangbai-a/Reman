import type { IMember, IMemberSection } from '../api/types.ts';

/** 未分组那一组的 key；分组的 ID 是 L_ 开头，不会和它撞。 */
export const UNSECTIONED_GROUP = 'unsectioned';

/** 一组候选成员：分组的名字，或者没分组的「未分组」。 */
export interface IMemberGroup {
	readonly key: string;
	readonly name: string;
	readonly members: readonly IMember[];
}

/**
 * 按成员页的分组把候选成员分组：分组按成员页的先后，最后是没分组的成员（有的话）。
 * 没有分组时返回 undefined，调用方照旧平铺；没有候选成员的分组不返回。一个成员只在一个分组里。
 */
export function groupMembers(members: readonly IMember[], sections: readonly IMemberSection[]): readonly IMemberGroup[] | undefined {
	if (sections.length === 0) return undefined;
	const inSection = new Set<string>();
	const groups: IMemberGroup[] = [];
	for (const section of sections) {
		const list = members.filter(member => section.memberIds.includes(member.memberId));
		for (const member of list) inSection.add(member.memberId);
		if (list.length > 0) groups.push({ key: section.sectionId, name: section.name, members: list });
	}
	const rest = members.filter(member => !inSection.has(member.memberId));
	if (rest.length > 0) groups.push({ key: UNSECTIONED_GROUP, name: '未分组', members: rest });
	return groups;
}
