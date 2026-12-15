import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArchiveRestore, ArrowDownUp, Check, ChevronRight, CircleAlert, Folder, FolderInput, Pause, Pencil, Play, Plus, Settings, Trash2, UserPlus, X } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useMatch, useNavigate } from 'react-router';
import { isSectionPath, sameSectionName } from '../../../src/members/sectionNames.ts';
import { api } from '../api/client.ts';
import { useGroups, useMemberFolders } from '../api/directory.ts';
import { queryKeys } from '../api/keys.ts';
import { useMemberStates } from '../api/member.ts';
import { useMemberOverview, useMemberSections, useMembers } from '../api/queries.ts';
import { useRuntimePlatform } from '../api/system.ts';
import type { IMemberFolderState, IMemberSection, IMember } from '../api/types.ts';
import { useSearchFocus } from '../chat/searchFocus.ts';
import { useInbox } from '../inbox/inbox.ts';
import { CollapseListButton } from '../layout/CollapseListButton.tsx';
import { HEADER_RIGHT } from '../layout/PanelToggles.tsx';
import { openMemberDialog, showNotice } from '../layout/uiState.ts';
import { errorMessage } from '../lib/errors.ts';
import { useNotifyHumans } from '../perspective/notifyHumans.ts';
import { usePreferences, type MemberFilter, type MemberSort } from '../stores.ts';
import { IconButton } from '../ui/Button.tsx';
import { CopyMenuItems, memberReference } from '../ui/CopyMenuItems.tsx';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { MENU_ITEM_CLASS, MenuContent, MenuItem, MenuSeparator } from '../ui/Menu.tsx';
import { PointMenu, useMenuTrigger, type IPoint } from '../ui/PointMenu.tsx';
import { keywords, matchesAll, SearchBox } from '../ui/SearchBox.tsx';
import { DELETE_DETAIL, PURGE_DETAIL } from './aiForm.ts';
import { issueHint } from './folderIssues.ts';
import { DeletedMemberRow, MemberRow } from './MemberRow.tsx';
import { SectionNameDialog } from './NewDialogs.tsx';

/** 「未分组」的折叠状态用这个标识记。 */
const UNSECTIONED = 'unsectioned';
/** 「工作目录所在分组」这一项在分组还不存在时的值；分组的 ID 是 L_ 开头，不会和它撞。 */
const WORKDIR_SECTION = 'workdir';
const FILTERS: readonly [MemberFilter, string][] = [['all', '全部'], ['ai', 'AI'], ['human', '真人']];
const SORTS: readonly [MemberSort, string][] = [['name', '按名字'], ['newest', '最新创建'], ['oldest', '最早创建']];

/** 成员菜单针对的成员，以及在哪个分组里点的（多一项「从分组移除」）。 */
interface IMemberMenu {
	readonly point: IPoint;
	readonly member: IMember;
	readonly sectionId?: string;
}

/**
 * 成员页的列表栏：全部成员，按分组显示，已删除的 AI 成员放在最底下。
 * 搜索按名字、备注、分组名找，不分组、平铺显示。
 */
export function MemberList() {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const members = useMembers();
	const overview = useMemberOverview();
	const sections = useMemberSections();
	const folders = useMemberFolders();
	const states = useMemberStates();
	const inbox = useInbox();
	const groups = useGroups();
	const notify = useNotifyHumans();
	const filter = usePreferences(state => state.memberFilter);
	const sort = usePreferences(state => state.memberSort);
	const collapsed = usePreferences(state => state.collapsedSections);
	const deletedOpen = usePreferences(state => state.deletedOpen);
	const set = usePreferences(state => state.set);
	const selectedId = useMatch('/members/:memberId')?.params.memberId;
	const [search, setSearch] = useState('');
	const words = keywords(search);
	const searching = words.length > 0;
	const input = useRef<HTMLInputElement>(null);
	const platform = useRuntimePlatform();
	// 分组名是不是路径分组：标题的目录图标、左侧省略和菜单文案都用这一个判断。
	// 运行时所在的系统还没取到时一律按普通分组处理：名字像另一平台的路径的普通分组，预填了会被运行时拒绝。
	const isDirectorySection = (name: string) => platform !== undefined && isSectionPath(name, platform);
	const focusRequested = useSearchFocus(state => state.requested);
	useEffect(() => {
		if (!focusRequested) return;
		input.current?.focus();
		input.current?.select();
		useSearchFocus.getState().done();
	}, [focusRequested]);

	const [menu, setMenu] = useState<IMemberMenu>();
	const [sectionMenu, setSectionMenu] = useState<{ point: IPoint; section: IMemberSection }>();
	const [renaming, setRenaming] = useState<IMemberSection>();
	const [removingSection, setRemovingSection] = useState<IMemberSection>();
	const [confirm, setConfirm] = useState<{ action: 'delete' | 'purge'; member: IMember }>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const all = members.data ?? [];
	const sectionList = sections.data ?? [];
	const memberById = new Map(all.map(member => [member.memberId, member]));
	const groupById = new Map((groups.data ?? []).map(group => [group.groupId, group]));
	const folderByMember = new Map((folders.data?.folders ?? []).filter(folder => folder.memberId).map(folder => [folder.memberId!, folder]));
	const brokenFolders = (folders.data?.folders ?? []).filter(folder => !folder.memberId && folder.status === 'error');
	const pendingByMember = new Map<string, number>();
	for (const item of inbox.items) pendingByMember.set(item.memberId, (pendingByMember.get(item.memberId) ?? 0) + 1);
	const sectionsOf = (memberId: string) => sectionList.filter(section => section.memberIds.includes(memberId));
	const matches = (member: IMember) => matchesAll([member.name, member.description, ...sectionsOf(member.memberId).map(section => section.name)].join(' '), words);
	const ofType = (member: IMember) => filter === 'all' || member.type === filter;
	// 位置稳定：按名字或创建时间排，不会因为 AI 在运行就跳动。
	const compare = sort === 'name'
		? (left: IMember, right: IMember) => left.name.localeCompare(right.name, 'zh-CN')
		: sort === 'newest'
			? (left: IMember, right: IMember) => right.createdAt - left.createdAt
			: (left: IMember, right: IMember) => left.createdAt - right.createdAt;
	const alive = all.filter(member => !member.deleted && ofType(member)).sort(compare);
	// 已删除的按删除时间，最近的在前；彻底删除的不列。
	const deleted = all.filter(member => member.type === 'ai' && member.deleted && !member.purged && ofType(member) && (!searching || matches(member)))
		.sort((left, right) => (right.deletedAt ?? 0) - (left.deletedAt ?? 0));

	const run = async (work: () => Promise<unknown>) => {
		setBusy(true);
		setError(undefined);
		try {
			await work();
			return true;
		} catch (caught) {
			setError(errorMessage(caught));
			return false;
		} finally {
			setBusy(false);
		}
	};
	const saveSections = (next: IMemberSection[], request: () => Promise<unknown>) => {
		queryClient.setQueryData(queryKeys.memberSections, next);
		void run(request).then(() => queryClient.invalidateQueries({ queryKey: queryKeys.memberSections }));
	};
	const moveSection = (sectionId: string, beforeId: string | undefined) => {
		const moving = sectionList.find(section => section.sectionId === sectionId);
		if (!moving || sectionId === beforeId) return;
		const rest = sectionList.filter(section => section.sectionId !== sectionId);
		const index = beforeId === undefined ? rest.length : rest.findIndex(section => section.sectionId === beforeId);
		rest.splice(index < 0 ? rest.length : index, 0, moving);
		saveSections(rest, () => api('PUT', '/v1/member-section-order', { sectionIds: rest.map(section => section.sectionId) }));
	};
	/** 把成员移到某个分组（null：从全部分组里移出）。一个成员只在一个分组里，运行时一次做完，返回新的全部分组。 */
	const moveTo = (memberId: string, sectionId: string | null) => void run(async () => {
		const { sections } = await api<{ sections: IMemberSection[] }>('PUT', `/v1/members/${memberId}/section`, { sectionId });
		queryClient.setQueryData(queryKeys.memberSections, sections);
	});
	/** 把成员移到以它的工作目录命名的分组，分组不存在时新建。 */
	const moveToWorkdir = (memberId: string) => void run(async () => {
		const { sections } = await api<{ sections: IMemberSection[] }>('POST', `/v1/members/${memberId}/workdir-section`);
		queryClient.setQueryData(queryKeys.memberSections, sections);
	});
	const memberAction = (member: IMember, path: string) => void run(async () => {
		await api('POST', `/v1/members/${member.memberId}/${path}`);
		await queryClient.invalidateQueries({ queryKey: queryKeys.members });
	});
	const confirmAction = async () => {
		if (!confirm) return;
		const { action, member } = confirm;
		const done = await run(async () => {
			if (action === 'delete') await api('DELETE', `/v1/members/${member.memberId}`);
			else await api('POST', `/v1/members/${member.memberId}/purge`);
			await queryClient.invalidateQueries({ queryKey: queryKeys.members });
		});
		if (!done) return;
		setConfirm(undefined);
		if (action === 'purge' && selectedId === member.memberId) navigate('/');
	};

	const row = (member: IMember, sectionId?: string) => (
		<MemberRow
			key={`${sectionId ?? ''}:${member.memberId}`}
			member={member}
			overview={overview.data?.get(member.memberId)}
			state={states.data?.get(member.memberId)}
			pending={pendingByMember.get(member.memberId) ?? 0}
			folder={folderByMember.get(member.memberId)}
			notify={notify.has(member.memberId)}
			words={words}
			selected={member.memberId === selectedId}
			memberById={memberById}
			groupById={groupById}
			onMenu={point => setMenu({ point, member, sectionId })}
		/>
	);
	const toggleCollapsed = (key: string) => set({ collapsedSections: collapsed.includes(key) ? collapsed.filter(item => item !== key) : [...collapsed, key] });

	let body: ReactNode;
	if (searching) {
		const found = alive.filter(matches);
		body = found.length === 0 && deleted.length === 0
			? <div className="px-4 py-3 text-[13px] text-fg-3">无匹配的成员</div>
			: found.map(member => row(member));
	} else if (sectionList.length === 0) {
		body = alive.map(member => row(member));
	} else {
		const unsectioned = alive.filter(member => sectionsOf(member.memberId).length === 0);
		body = (
			<>
				<SectionList
					sections={sectionList}
					membersOf={section => alive.filter(member => section.memberIds.includes(member.memberId))}
					hideEmpty={filter !== 'all'}
					collapsed={collapsed}
					onToggle={toggleCollapsed}
					onMove={moveSection}
					onMenu={(point, section) => setSectionMenu({ point, section })}
					isPath={isDirectorySection}
					renderRow={row}
				/>
				{unsectioned.length > 0 && (
					<Section title="未分组" count={unsectioned.length} isPath={false} open={!collapsed.includes(UNSECTIONED)} onToggle={() => toggleCollapsed(UNSECTIONED)}>
						{unsectioned.map(member => row(member))}
					</Section>
				)}
			</>
		);
	}

	const menuMember = menu && (memberById.get(menu.member.memberId) ?? menu.member);
	const menuSection = menu?.sectionId ? sectionList.find(section => section.sectionId === menu.sectionId) : undefined;
	// 成员的工作目录所在分组：已经存在时就是列表里的那个分组，这时下面的列表里不再重复列它。
	const workdirSection = menuMember?.workingDirectory ? sectionList.find(section => sameSectionName(section.name, menuMember.workingDirectory!, platform)) : undefined;
	const menuSectionId = menuMember ? sectionList.find(section => section.memberIds.includes(menuMember.memberId))?.sectionId : undefined;
	const listedSections = sectionList.filter(section => section.sectionId !== workdirSection?.sectionId);
	// 从分组的菜单里新建成员：建好就移进这个分组；分组是路径时预填这个目录，否则用默认目录。
	const newMemberIn = (section: IMemberSection) => {
		openMemberDialog({
			kind: 'newAi', directory: isDirectorySection(section.name) ? section.name : undefined,
			onCreated: async memberId => {
				try {
					const { sections } = await api<{ sections: IMemberSection[] }>('PUT', `/v1/members/${memberId}/section`, { sectionId: section.sectionId });
					queryClient.setQueryData(queryKeys.memberSections, sections);
				} catch (caught) {
					// 成员已经建好了：只说明没移进分组，不把它当成新建失败。提示放在页面顶上，这时列表可能已经卸载。
					showNotice(`成员已创建，但没能移入分组：${errorMessage(caught)}`);
				}
			},
		});
	};
	return (
		<aside className="flex min-h-0 w-full flex-1 flex-col border-r border-line bg-pane">
			<header className={clsx('flex h-12 shrink-0 items-center gap-1 border-b border-line pl-4', HEADER_RIGHT)}>
				<span className="flex-1 font-semibold">成员</span>
				<DropdownMenu.Root>
					<DropdownMenu.Trigger asChild>
						<IconButton label="新建"><Plus size={17} /></IconButton>
					</DropdownMenu.Trigger>
					<MenuContent align="end">
						<MenuItem onSelect={() => openMemberDialog({ kind: 'newAi' })}>新建 AI 成员</MenuItem>
						<MenuItem onSelect={() => openMemberDialog({ kind: 'newHuman' })}>新建真人</MenuItem>
						<MenuSeparator />
						<MenuItem onSelect={() => openMemberDialog({ kind: 'newSection' })}>新建分组</MenuItem>
					</MenuContent>
				</DropdownMenu.Root>
				<CollapseListButton />
			</header>
			<div className="shrink-0 px-3 pt-2">
				<SearchBox ref={input} value={search} onChange={setSearch} placeholder="搜索成员" />
			</div>
			<div className="flex shrink-0 items-center gap-1 px-3 pb-1 pt-1.5">
				<div className="flex flex-1 items-center gap-0.5 text-[13px]">
					{FILTERS.map(([value, label]) => (
						<button
							key={value}
							type="button"
							aria-pressed={filter === value}
							onClick={() => set({ memberFilter: value })}
							className={clsx('rounded-md px-2 py-0.5', filter === value ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover')}
						>
							{label}
						</button>
					))}
				</div>
				<DropdownMenu.Root>
					<DropdownMenu.Trigger asChild>
						<IconButton label="排序" className="size-7"><ArrowDownUp size={15} /></IconButton>
					</DropdownMenu.Trigger>
					<MenuContent align="end">
						{SORTS.map(([value, label]) => (
							<MenuItem key={value} onSelect={() => set({ memberSort: value })}>
								<span className="flex-1">{label}</span>
								{sort === value && <Check size={14} className="text-accent" />}
							</MenuItem>
						))}
					</MenuContent>
				</DropdownMenu.Root>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto pb-2">
				{members.isError && <div className="px-4 py-3 text-[13px] text-danger">加载失败：{members.error.message}</div>}
				{error && !confirm && (
					<div className="mx-3 mb-1 flex items-start gap-1.5 rounded-md bg-danger-soft px-2.5 py-1.5 text-[13px] text-danger">
						<span className="min-w-0 flex-1">操作失败：{error}</span>
						<button type="button" aria-label="知道了" onClick={() => setError(undefined)}><X size={14} /></button>
					</div>
				)}
				{!searching && brokenFolders.length > 0 && <BrokenFolders folders={brokenFolders} />}
				{body}
				{deleted.length > 0 && (
					<Section title="已删除" count={deleted.length} isPath={false} plainCount open={searching || deletedOpen} onToggle={() => set({ deletedOpen: !deletedOpen })}>
						{deleted.map(member => (
							<DeletedMemberRow key={member.memberId} member={member} words={words} selected={member.memberId === selectedId} onMenu={point => setMenu({ point, member })} />
						))}
					</Section>
				)}
			</div>

			<PointMenu point={menu?.point} onClose={() => setMenu(undefined)}>
				{menuMember && <CopyMenuItems reference={memberReference(menuMember)} id={menuMember.memberId} />}
				{menuMember && <MenuSeparator />}
				{menuMember && !menuMember.deleted && (
					<>
						<MenuItem onSelect={() => openMemberDialog({ kind: 'settings', memberId: menuMember.memberId })}><Settings size={15} />设置</MenuItem>
						{menuMember.type === 'ai' && (
							<MenuItem onSelect={() => openMemberDialog({ kind: 'newAi', templateMemberId: menuMember.memberId })}><UserPlus size={15} />以此成员为模板新建成员</MenuItem>
						)}
						<DropdownMenu.Sub>
							<DropdownMenu.SubTrigger className={clsx(MENU_ITEM_CLASS, 'data-[state=open]:bg-hover')}>
								<FolderInput size={15} /><span className="flex-1">移动到分组</span><ChevronRight size={14} className="text-fg-3" />
							</DropdownMenu.SubTrigger>
							<DropdownMenu.Portal>
								<DropdownMenu.SubContent sideOffset={4} className="menu-panel max-h-[60vh] min-w-44 max-w-72">
									{/* 一个成员只在一个分组里：所在的分组打勾，点别的分组就移过去，点已打勾的不做事。 */}
									<DropdownMenu.RadioGroup
										value={menuSectionId ?? ''}
										onValueChange={value => {
											if (value === WORKDIR_SECTION) moveToWorkdir(menuMember.memberId);
											else if (value !== menuSectionId) moveTo(menuMember.memberId, value);
										}}
									>
										{menuMember.workingDirectory && (
											<DropdownMenu.RadioItem value={workdirSection?.sectionId ?? WORKDIR_SECTION} className={MENU_ITEM_CLASS}>
												<MenuCheck /><span className="truncate">工作目录所在分组</span>
											</DropdownMenu.RadioItem>
										)}
										{menuMember.workingDirectory && listedSections.length > 0 && <MenuSeparator />}
										{listedSections.map(section => (
											<DropdownMenu.RadioItem key={section.sectionId} value={section.sectionId} className={MENU_ITEM_CLASS}>
												<MenuCheck /><SectionName name={section.name} isPath={isDirectorySection(section.name)} />
											</DropdownMenu.RadioItem>
										))}
									</DropdownMenu.RadioGroup>
									{(menuMember.workingDirectory || listedSections.length > 0) && <MenuSeparator />}
									<MenuItem onSelect={() => openMemberDialog({ kind: 'newSection', addMemberId: menuMember.memberId })}><span className="size-4" />新建分组…</MenuItem>
								</DropdownMenu.SubContent>
							</DropdownMenu.Portal>
						</DropdownMenu.Sub>
						{/* 分组名放不下时从左边省略，整行不折行：否则「移除」两个字会被挤到下一行。 */}
						{menuSection && (
							<MenuItem className="max-w-72" onSelect={() => moveTo(menuMember.memberId, null)}><X size={15} /><span className="flex min-w-0 items-center whitespace-nowrap">从「<SectionName name={menuSection.name} icon={false} isPath={isDirectorySection(menuSection.name)} />」移除</span></MenuItem>
						)}
						{menuMember.type === 'ai' && (
							<>
								<MenuSeparator />
								{menuMember.paused
									? <MenuItem onSelect={() => memberAction(menuMember, 'resume')}><Play size={15} />恢复运行</MenuItem>
									: <MenuItem onSelect={() => memberAction(menuMember, 'pause')}><Pause size={15} />暂停</MenuItem>}
								<MenuItem className="text-danger" onSelect={() => setConfirm({ action: 'delete', member: menuMember })}><Trash2 size={15} />删除</MenuItem>
							</>
						)}
					</>
				)}
				{menuMember?.deleted && (
					<>
						<MenuItem onSelect={() => memberAction(menuMember, 'restore')}><ArchiveRestore size={15} />恢复</MenuItem>
						<MenuItem className="text-danger" onSelect={() => setConfirm({ action: 'purge', member: menuMember })}><Trash2 size={15} />彻底删除</MenuItem>
					</>
				)}
			</PointMenu>
			<PointMenu point={sectionMenu?.point} onClose={() => setSectionMenu(undefined)}>
				{sectionMenu && (
					<>
						<MenuItem onSelect={() => newMemberIn(sectionMenu.section)}>
							<UserPlus size={15} />{isDirectorySection(sectionMenu.section.name) ? '在此目录新建成员' : '在此分组新建成员'}
						</MenuItem>
						<MenuSeparator />
						<MenuItem onSelect={() => setRenaming(sectionMenu.section)}><Pencil size={15} />重命名</MenuItem>
						<MenuItem className="text-danger" onSelect={() => setRemovingSection(sectionMenu.section)}><Trash2 size={15} />删除分组</MenuItem>
					</>
				)}
			</PointMenu>

			<SectionNameDialog
				open={!!renaming}
				onOpenChange={open => !open && setRenaming(undefined)}
				title="重命名分组"
				initial={renaming?.name ?? ''}
				submitLabel="保存"
				onSubmit={async name => {
					await api('PUT', `/v1/member-sections/${renaming!.sectionId}`, { name });
					await queryClient.invalidateQueries({ queryKey: queryKeys.memberSections });
				}}
			/>
			<ConfirmDialog
				open={!!removingSection}
				onOpenChange={open => !open && setRemovingSection(undefined)}
				title="删除分组？"
				// 分组名可能是很长的路径，放进标题会把关闭按钮挤出对话框：名字放正文里，长的换行。
				detail={<>「<span className="break-all">{removingSection?.name ?? ''}</span>」中的成员不受影响。</>}
				confirmLabel="删除"
				busy={busy}
				onConfirm={() => {
					const section = removingSection!;
					setRemovingSection(undefined);
					saveSections(sectionList.filter(item => item.sectionId !== section.sectionId), () => api('DELETE', `/v1/member-sections/${section.sectionId}`));
				}}
			/>
			<ConfirmDialog
				open={!!confirm}
				onOpenChange={open => {
					if (open) return;
					setConfirm(undefined);
					setError(undefined);
				}}
				title={confirm?.action === 'purge' ? `彻底删除 ${confirm.member.name}？` : `删除 ${confirm?.member.name ?? ''}？`}
				detail={confirm?.action === 'purge' ? PURGE_DETAIL : DELETE_DETAIL}
				confirmLabel={confirm?.action === 'purge' ? '彻底删除' : '删除'}
				busy={busy}
				error={confirm ? error : undefined}
				onConfirm={() => void confirmAction()}
			/>
		</aside>
	);
}

/** 分组：标题可以折叠、右键改名删除、拖动调整先后。 */
function SectionList({ sections, membersOf, hideEmpty, collapsed, onToggle, onMove, onMenu, isPath, renderRow }: {
	sections: readonly IMemberSection[];
	/** 分组名是不是路径：路径分组带目录图标、从左边省略。 */
	isPath: (name: string) => boolean;
	membersOf: (section: IMemberSection) => IMember[];
	/** 按类型筛选时，空的分组不显示。 */
	hideEmpty: boolean;
	collapsed: readonly string[];
	onToggle: (sectionId: string) => void;
	onMove: (sectionId: string, beforeId: string | undefined) => void;
	onMenu: (point: IPoint, section: IMemberSection) => void;
	renderRow: (member: IMember, sectionId: string) => ReactNode;
}) {
	const [dragging, setDragging] = useState<string>();
	/** 放在哪个分组前面；null 是放到最后。 */
	const [dropBefore, setDropBefore] = useState<string | null>();
	const shown = sections.map(section => ({ section, members: membersOf(section) })).filter(item => !hideEmpty || item.members.length > 0);
	const onDragOver = (event: DragEvent<HTMLElement>, index: number) => {
		if (!dragging) return;
		event.preventDefault();
		const rect = event.currentTarget.getBoundingClientRect();
		const after = event.clientY > rect.top + rect.height / 2;
		setDropBefore(after ? shown[index + 1]?.section.sectionId ?? null : shown[index]!.section.sectionId);
	};
	const reset = () => {
		setDragging(undefined);
		setDropBefore(undefined);
	};
	return shown.map(({ section, members }, index) => (
		<Section
			key={section.sectionId}
			title={section.name}
			count={members.length}
			isPath={isPath(section.name)}
			open={!collapsed.includes(section.sectionId)}
			onToggle={() => onToggle(section.sectionId)}
			onMenu={point => onMenu(point, section)}
			drag={{
				dropMark: dragging === undefined ? undefined : dropBefore === section.sectionId ? 'before' : dropBefore === null && index === shown.length - 1 ? 'after' : undefined,
				onDragStart: event => {
					event.dataTransfer.effectAllowed = 'move';
					event.dataTransfer.setData('text/plain', section.sectionId);
					setDragging(section.sectionId);
				},
				onDragOver: event => onDragOver(event, index),
				onDrop: event => {
					event.preventDefault();
					if (dragging && dropBefore !== undefined) onMove(dragging, dropBefore ?? undefined);
					reset();
				},
				// 没放在分组标题上（拖到别处或按了 Esc）时不移动。
				onDragEnd: reset,
			}}
		>
			{members.map(member => renderRow(member, section.sectionId))}
		</Section>
	));
}

interface ISectionDrag {
	readonly dropMark: 'before' | 'after' | undefined;
	readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
	readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
	readonly onDrop: (event: DragEvent<HTMLElement>) => void;
	readonly onDragEnd: () => void;
}

/** 一组成员：标题左边是折叠箭头和名字（名字是路径时带目录图标），右边写「N 人」；点标题折叠。给了 onMenu 时标题上右键、长按有菜单，给了 drag 时可以拖动。 */
function Section({ title, count, plainCount = false, isPath, open, onToggle, onMenu, drag, children }: {
	title: string;
	count: number;
	/** 名字是不是路径：路径分组带目录图标、从左边省略。 */
	isPath: boolean;
	/** 数字直接跟在名字后面，不写「人」也不靠右：只给「已删除」用，它不是分组。 */
	plainCount?: boolean;
	open: boolean;
	onToggle: () => void;
	onMenu?: (point: IPoint) => void;
	drag?: ISectionDrag;
	children: ReactNode;
}) {
	const trigger = useMenuTrigger(point => onMenu?.(point));
	return (
		<section className="mt-1">
			<div
				draggable={!!drag}
				onDragStart={drag?.onDragStart}
				onDragOver={drag?.onDragOver}
				onDrop={drag?.onDrop}
				onDragEnd={drag?.onDragEnd}
				{...(onMenu ? trigger : {})}
				className="group relative px-3 transition-colors hover:bg-hover"
			>
				{drag?.dropMark && <span className={clsx('absolute inset-x-3 h-0.5 rounded bg-accent', drag.dropMark === 'before' ? 'top-0' : 'bottom-0')} />}
				<button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full cursor-pointer items-center gap-1 px-1 pb-1 pt-1.5 text-left text-xs text-fg-3 transition-colors group-hover:text-fg-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent">
					<ChevronRight size={12} className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />
					<SectionName name={title} isPath={isPath} />
					<span className={clsx('shrink-0', plainCount || 'ml-auto pl-2 tabular-nums')}>{count}{plainCount ? '' : ' 人'}</span>
				</button>
			</div>
			{open && children}
		</section>
	);
}

/** 菜单项前面的勾：选中的那一项显示，没选中的占着位置让文字对齐。 */
function MenuCheck() {
	return <span className="flex size-4 shrink-0 items-center justify-center"><DropdownMenu.ItemIndicator><Check size={14} className="text-accent" /></DropdownMenu.ItemIndicator></span>;
}

/**
 * 分组名。名字是路径时前面带一个目录图标（icon 为 false 时不带：用在句子里的时候），放不下就省略前面的路径、留后面的目录名
 * （目录名比前面的路径有信息），悬停看全。
 * 做法：外层从右往左排（direction: rtl），省略号就落在左边；内层再按从左往右排，路径本身不会颠倒。
 * isPath：这个分组是不是路径分组，由调用方判断（运行时所在的系统还没取到时按普通分组算，图标和菜单文案保持一致）。
 */
function SectionName({ name, icon = true, isPath }: { name: string; icon?: boolean; isPath: boolean }) {
	if (!isPath) return <span className="min-w-0 truncate">{name}</span>;
	if (!icon) return <span className="min-w-0 truncate [direction:rtl]" title={name}><span className="[direction:ltr] [unicode-bidi:isolate]">{name}</span></span>;
	return (
		<span className="flex min-w-0 items-center gap-1">
			<Folder size={12} className="shrink-0" />
			<span className="min-w-0 truncate [direction:rtl]" title={name}>
				<span className="[direction:ltr] [unicode-bidi:isolate]">{name}</span>
			</span>
		</span>
	);
}

/** 读不出成员的文件夹。 */
function BrokenFolders({ folders }: { folders: readonly IMemberFolderState[] }) {
	const [open, setOpen] = useState(false);
	return (
		<div className="mx-3 mb-1 mt-1 rounded-lg bg-danger-soft px-2.5 py-1.5 text-[13px] text-danger">
			<button type="button" onClick={() => setOpen(value => !value)} className="flex w-full items-center gap-1.5 text-left">
				<CircleAlert size={14} />
				<span className="flex-1">{folders.length} 个成员配置有误</span>
				<ChevronRight size={14} className={clsx('transition-transform', open && 'rotate-90')} />
			</button>
			{open && (
				<div className="mt-1.5 space-y-1.5">
					{folders.map(folder => (
						<div key={folder.name}>
							<div className="font-medium">
								{folder.memberId
									? <button type="button" className="hover:underline" title="打开成员设置" onClick={() => openMemberDialog({ kind: 'settings', memberId: folder.memberId! })}>{folder.name}</button>
									: folder.name}
							</div>
							{folder.issues.map((issue, index) => {
								const hint = issueHint(issue);
								return <div key={index} className="text-xs">{issue}{hint && <div className="mt-0.5 text-fg-3">{hint}</div>}</div>;
							})}
						</div>
					))}
				</div>
			)}
		</div>
	);
}
