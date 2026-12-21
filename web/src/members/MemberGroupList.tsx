import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { isSectionPath } from '../../../src/members/sectionNames.ts';
import { useRuntimePlatform } from '../api/system.ts';
import type { IMember } from '../api/types.ts';
import { SectionName } from './SectionName.tsx';
import type { IMemberGroup } from './memberGroups.ts';

/**
 * 可折叠的成员分组列表：组头是折叠箭头、分组名（路径分组带目录图标、从左边省略）和人数，点组头折叠。
 * 折叠状态只在这个组件活着的时候：弹窗、弹出层关掉再开都是展开的，不动成员页折叠了哪些分组的偏好。
 */
export function MemberGroupList({ groups, renderRow }: { groups: readonly IMemberGroup[]; renderRow: (member: IMember) => ReactNode }) {
	const platform = useRuntimePlatform();
	// 运行时所在的系统还没取到时按普通分组算，和成员页一致。
	const isPath = (name: string) => platform !== undefined && isSectionPath(name, platform);
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
	const toggle = (key: string) => setCollapsed(current => {
		const next = new Set(current);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		return next;
	});
	return (
		<>
			{groups.map(group => {
				const open = !collapsed.has(group.key);
				return (
					<div key={group.key}>
						<button
							type="button"
							aria-expanded={open}
							onClick={() => toggle(group.key)}
							className="flex w-full items-center gap-1 px-2.5 py-1 text-left text-xs text-fg-3 hover:bg-hover"
						>
							<ChevronRight size={12} className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
							<SectionName name={group.name} isPath={isPath(group.name)} />
							<span className="ml-auto shrink-0 pl-2 tabular-nums">{group.members.length} 人</span>
						</button>
						{open && group.members.map(renderRow)}
					</div>
				);
			})}
		</>
	);
}
