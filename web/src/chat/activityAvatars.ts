/** 一行里最多叠几个头像。 */
export const MAX_ACTIVITY_AVATARS = 4;

interface IAvatarRow {
	readonly member: { readonly memberId: string };
}

/**
 * 头像组按「其余成员取前 3 个放左侧 + 当前文案成员放最右」排列，共最多 4 个。
 * 多出来的数量是 +N，放在叠放组最左侧；文案成员始终包含在头像里。
 */
export function arrangeActivityAvatars<T extends IAvatarRow>(rows: readonly T[], shownId: string): { readonly avatars: readonly T[]; readonly extra: number } {
	const shown = rows.find(row => row.member.memberId === shownId) ?? rows[0];
	if (!shown) return { avatars: [], extra: 0 };
	const others = rows.filter(row => row.member.memberId !== shown.member.memberId).slice(0, MAX_ACTIVITY_AVATARS - 1);
	const avatars = [...others, shown];
	return { avatars, extra: Math.max(0, rows.length - avatars.length) };
}
