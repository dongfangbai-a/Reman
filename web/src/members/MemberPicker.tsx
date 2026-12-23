import clsx from 'clsx';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { useMemberSections } from '../api/queries.ts';
import type { IMember } from '../api/types.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { INPUT_CLASS } from '../ui/Dialog.tsx';
import { MemberNote } from '../ui/MemberNote.tsx';
import { Highlighted, keywords, matchesAll } from '../ui/SearchBox.tsx';
import { MemberGroupList } from './MemberGroupList.tsx';
import { groupMembers, type IMemberGroup } from './memberGroups.ts';

/**
 * 多选成员：可以按名字和备注筛选，AI 在前。左右两栏：左边已选（按加入顺序，新选的在前），右边其他成员，
 * 点一下在两栏之间移动，选中的成员不会从眼前跳走；容器窄于 20rem 时退回上下。showType：每行右侧显示 AI / 真人 标签，
 * 候选里只有 AI 时可以关掉。listClassName：两栏列表的最大高度类，默认 max-h-64。
 * 右栏按成员页的分组显示、可以折叠（没有分组时和搜索时是平铺的）；左栏按加入顺序，不分组。
 */
export function MemberPicker({ candidates, selected, onChange, showType = true, listClassName = 'max-h-64' }: {
	candidates: readonly IMember[];
	selected: readonly string[];
	onChange: (selected: string[]) => void;
	showType?: boolean;
	listClassName?: string;
}) {
	const [filter, setFilter] = useState('');
	const sections = useMemberSections().data ?? [];
	const words = keywords(filter);
	const searching = words.length > 0;
	const ordered = candidates
		.filter(member => matchesAll(`${member.name} ${member.description}`, words))
		.sort((left, right) => (left.type === right.type ? left.name.localeCompare(right.name, 'zh-CN') : left.type === 'ai' ? -1 : 1));
	const byId = new Map(ordered.map(member => [member.memberId, member]));
	// 已选栏按加入顺序倒序，新选的排最前，从右栏点完立刻能在左栏第一行看到。
	const chosen = [...selected].reverse().flatMap(id => {
		const member = byId.get(id);
		return member ? [member] : [];
	});
	const others = ordered.filter(member => !selected.includes(member.memberId));
	// 右栏按成员页的分组显示，可以折叠；搜索时是平铺的搜索结果，没有分组时也平铺。
	const groups = searching ? undefined : groupMembers(others, sections);
	const toggle = (memberId: string) => onChange(selected.includes(memberId) ? selected.filter(id => id !== memberId) : [...selected, memberId]);
	const row = (member: IMember) => {
		const checked = selected.includes(member.memberId);
		return (
			<button
				key={member.memberId}
				type="button"
				role="checkbox"
				aria-checked={checked}
				onClick={() => toggle(member.memberId)}
				className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[13px] hover:bg-hover"
			>
				<span className={clsx('flex size-4 shrink-0 items-center justify-center rounded border', checked ? 'border-accent bg-accent text-on-accent' : 'border-line-strong')}>
					{checked && <Check size={12} />}
				</span>
				<Avatar member={member} size={22} />
				<span className="flex min-w-0 flex-1 items-baseline gap-1.5">
					<span className="min-w-0 truncate"><Highlighted text={member.name} words={words} /></span>
					<MemberNote member={member}><Highlighted text={member.description} words={words} /></MemberNote>
				</span>
				{showType && <span className="shrink-0 text-xs text-fg-3">{member.type === 'ai' ? 'AI' : '真人'}</span>}
			</button>
		);
	};
	const column = (title: string, members: readonly IMember[], empty: string, groups?: readonly IMemberGroup[]) => (
		<div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line">
			<div className="shrink-0 border-b border-line bg-raised px-2.5 py-1 text-xs font-medium text-fg-3">{title}</div>
			<div className={clsx('min-h-0 overflow-y-auto', listClassName)}>
				{members.length === 0 && <div className="px-3 py-4 text-center text-[13px] text-fg-3">{empty}</div>}
				{groups ? <MemberGroupList groups={groups} renderRow={row} /> : members.map(row)}
			</div>
		</div>
	);
	return (
		<div className="@container">
			<input value={filter} onChange={event => setFilter(event.target.value)} placeholder="搜索成员" className={INPUT_CLASS} />
			<div className="mt-1.5 grid grid-cols-1 gap-2 @min-[20rem]:grid-cols-2">
				{column(`已选 · ${selected.length}`, chosen, selected.length === 0 ? '点击成员加入' : '没有匹配的已选成员')}
				{column('其他成员', others, ordered.length === 0 ? (searching ? '没有匹配的成员' : '暂无可选的成员') : (searching ? '没有匹配的其他成员' : '没有其他成员'), groups)}
			</div>
		</div>
	);
}
