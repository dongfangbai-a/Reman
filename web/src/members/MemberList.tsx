import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArchiveRestore, ArrowDownUp, Bell, Check, ChevronRight, CircleAlert, Eye, FolderInput, Pause, Pencil, Play, Plus, Settings, Trash2, UserPlus, X } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import { useMatch, useNavigate } from 'react-router';
import { isSectionPath, sameSectionName } from '../../../src/members/sectionNames.ts';
import { api } from '../api/client.ts';
import { useGroups, useMemberFolders } from '../api/directory.ts';
import { queryKeys } from '../api/keys.ts';
import { useMemberStates } from '../api/member.ts';
import { useNotificationSettings } from '../api/notifications.ts';
import { useMemberOverview, useMemberSections, useMembers } from '../api/queries.ts';
import { useRuntimePlatform } from '../api/system.ts';
import type { IMemberFolderState, IMemberSection, IMember } from '../api/types.ts';
import { useSearchFocus } from '../chat/searchFocus.ts';
import { isDesktop } from '../desktop/platform.ts';
import { useInbox } from '../inbox/inbox.ts';
import { CollapseListButton } from '../layout/CollapseListButton.tsx';
import { HEADER_RIGHT } from '../layout/PanelToggles.tsx';
import { openMemberDialog, showNotice } from '../layout/uiState.ts';
import { errorMessage } from '../lib/errors.ts';
import { requestNotificationPermission } from '../notifications.ts';
import { useNotifyHumans } from '../perspective/notifyHumans.ts';
import { usePreferences, type MemberFilter, type MemberSort } from '../stores.ts';
import { IconButton } from '../ui/Button.tsx';
import { CopyMenuItems, memberReference } from '../ui/CopyMenuItems.tsx';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { MENU_ITEM_CLASS, MenuContent, MenuItem, MenuSeparator } from '../ui/Menu.tsx';
import { PointMenu, useMenuTrigger, type IPoint } from '../ui/PointMenu.tsx';
import { keywords, matchesAll, SearchBox } from '../ui/SearchBox.tsx';
import { DELETE_DETAIL, DELETE_MANY_DETAIL, PURGE_DETAIL } from './aiForm.ts';
import { usePerspectiveEntry } from '../perspective/notifyHumans.ts';
import { issueHint } from './folderIssues.ts';
import { DeletedMemberRow, MemberRow } from './MemberRow.tsx';
import { SectionNameDialog } from './NewDialogs.tsx';
import { SectionName } from './SectionName.tsx';

/** 「未分组」的折叠状态用这个标识记。 */
const UNSECTIONED = 'unsectioned';
/** 「工作目录所在分组」这一项在分组还不存在时的值；分组的 ID 是 L_ 开头，不会和它撞。 */
const WORKDIR_SECTION = 'workdir';
/** 拖成员时 dataTransfer 里放成员 ID 用的类型，和拖分组（text/plain 放分组 ID）分开。 */
const MEMBER_DRAG_TYPE = 'application/x-reman-member';

/**
 * 拖动时跟着光标的卡片：把拖的元素复制一份，包进一张不透明的卡片，自己跟着光标走。
 * 不用浏览器自带的拖动图：它会把源元素拖动时的变淡（opacity）一起拍进去，分组标题本身又没底色，看上去很淡；
 * 原生拖动图换成一张 1×1 的透明图，真正显示的是这张卡片。extra 是多选拖动时的个数，写在卡片右上角。
 */
let dragCard: { readonly element: HTMLElement; readonly place: (clientX: number, clientY: number) => void } | undefined;

/** 拖动中光标在页面上移动时（dragover 会冒泡到 window），把卡片挪到光标下面。 */
function moveDragCard(event: globalThis.DragEvent): void {
	dragCard?.place(event.clientX, event.clientY);
}

function stopDragCard(): void {
	if (!dragCard) return;
	dragCard.element.remove();
	dragCard = undefined;
	window.removeEventListener('dragover', moveDragCard);
	window.removeEventListener('dragend', stopDragCard);
	window.removeEventListener('drop', stopDragCard);
}

function startDragCard(event: DragEvent<HTMLElement>, extra?: string): void {
	stopDragCard();
	const source = event.currentTarget;
	const rect = source.getBoundingClientRect();
	const clone = source.cloneNode(true) as HTMLElement;
	clone.style.width = `${rect.width}px`;
	clone.style.margin = '0';
	const card = document.createElement('div');
	card.className = 'pointer-events-none fixed left-0 top-0 z-50 rounded-lg border border-line-strong bg-raised shadow-lg';
	card.setAttribute('aria-hidden', 'true');
	card.append(clone);
	if (extra !== undefined) {
		const badge = document.createElement('span');
		badge.className = 'absolute -right-1.5 -top-1.5 rounded-full bg-accent px-1.5 text-[11px] font-medium leading-[18px] text-on-accent';
		badge.textContent = extra;
		card.append(badge);
	}
	// 保持按下时光标在卡片上的相对位置，卡片不跳。
	const grabX = event.clientX - rect.left;
	const grabY = event.clientY - rect.top;
	const place = (clientX: number, clientY: number) => {
		card.style.transform = `translate(${clientX - grabX}px, ${clientY - grabY}px)`;
	};
	place(event.clientX, event.clientY);
	document.body.append(card);
	dragCard = { element: card, place };
	window.addEventListener('dragover', moveDragCard);
	window.addEventListener('dragend', stopDragCard);
	// 页面内松手时 drop 也会冒泡到 window：源行中途被卸载（dragend 冒泡不到）时卡片也能及时消失。
	window.addEventListener('drop', stopDragCard);
	// 原生拖动图换成 1×1 的透明图：不然浏览器还会在光标下面画一张自己的（很淡）。
	const blank = document.createElement('div');
	blank.style.cssText = 'position:fixed;left:-10px;top:-10px;width:1px;height:1px;';
	document.body.append(blank);
	event.dataTransfer.setDragImage(blank, 0, 0);
	setTimeout(() => blank.remove(), 0);
}
const FILTERS: readonly [MemberFilter, string][] = [['ai', 'AI'], ['human', '真人'], ['all', '全部']];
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
	// 切到某个成员的视角：和视角页的切换器同一个入口，打开那个视角上次打开的对话。
	const entry = usePerspectiveEntry();
	const members = useMembers();
	const overview = useMemberOverview();
	const sections = useMemberSections();
	const folders = useMemberFolders();
	const states = useMemberStates();
	const notifications = useNotificationSettings();
	const stopReminders = new Set(notifications.data?.settings.stopReminderMemberIds);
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
	/** 成员列表这一栏：点它以外的地方（菜单、对话框等浮层除外）清空多选。 */
	const aside = useRef<HTMLElement>(null);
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
	const [confirm, setConfirm] = useState<{ action: 'delete' | 'purge'; members: readonly IMember[] }>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	/** 正在拖的成员 ID（拖选中的一行时是全部选中的），以及放下目标（分组 ID 或 UNSECTIONED）；没在拖时都是 undefined。 */
	const [dragIds, setDragIds] = useState<readonly string[]>();
	const [dropSection, setDropSection] = useState<string>();
	/** 多选：选中的成员 ID。只在内存里；Shift 连选的起点就是显示顺序里第一个选中的成员。 */
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());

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

	/** 当前显示出来的成员，按列表里的先后（折叠的分组里的成员不算）：Shift 连选按这个顺序。 */
	const visibleOrder = (): readonly IMember[] => {
		if (searching) return alive.filter(matches);
		if (sectionList.length === 0) return alive;
		const ordered: IMember[] = [];
		for (const section of sectionList) {
			if (collapsed.includes(section.sectionId)) continue;
			ordered.push(...alive.filter(member => section.memberIds.includes(member.memberId)));
		}
		const unsectioned = alive.filter(member => sectionsOf(member.memberId).length === 0);
		if (unsectioned.length > 0 && !collapsed.includes(UNSECTIONED)) ordered.push(...unsectioned);
		return ordered;
	};
	const clearPick = () => {
		setPicked(new Set());
	};
	/** Ctrl/⌘ 点击：切换这一个的选中。 */
	const pickToggle = (memberId: string) => {
		setPicked(current => {
			const next = new Set(current);
			if (next.has(memberId)) next.delete(memberId);
			else next.add(memberId);
			return next;
		});
	};
	/** Shift 点击：从显示顺序里第一个选中的成员（没有选中时就是这一行）到这一行全选。 */
	const pickRange = (memberId: string) => {
		const order = visibleOrder().map(member => member.memberId);
		const to = order.indexOf(memberId);
		if (to < 0) return;
		const first = order.findIndex(id => picked.has(id));
		const from = first < 0 ? to : first;
		setPicked(new Set(order.slice(Math.min(from, to), Math.max(from, to) + 1)));
	};
	/** 点击成员行：Ctrl/⌘ 切换选中、Shift 连选，都不跳转；普通点击照常打开，清掉多选。 */
	const clickMember = (memberId: string, event: MouseEvent<HTMLAnchorElement>) => {
		if (event.shiftKey || event.ctrlKey || event.metaKey) {
			event.preventDefault();
			// 选中的点击不把焦点留在行上：之前点开的成员那一行可能还带着焦点，按着 Shift/Ctrl 会显出浏览器默认的黑色焦点框。
			const active = document.activeElement;
			if (active instanceof HTMLAnchorElement && aside.current?.contains(active)) active.blur();
			if (event.shiftKey) pickRange(memberId);
			else pickToggle(memberId);
			return;
		}
		// 普通点击打开成员，焦点同样不留在这行上（之后按 Shift 不会在它上面显出焦点框）。
		event.currentTarget.blur();
		if (picked.size > 0) clearPick();
	};
	// 换了筛选、排序或搜索词：显示的不是原来那批成员了，多选清空。
	useEffect(() => {
		setPicked(current => current.size === 0 ? current : new Set());
	}, [filter, sort, search]);
	// 成员被删掉或彻底删除、所在的分组折叠了、搜索时不再匹配，都从多选里去掉（比如把选中的成员移到了折叠或不匹配的分组）：看不见的成员不算选中。
	useEffect(() => {
		setPicked(current => {
			if (current.size === 0) return current;
			const visible = new Set(visibleOrder().map(member => member.memberId));
			const next = new Set([...current].filter(id => visible.has(id)));
			return next.size === current.size ? current : next;
		});
	}, [members.data, sections.data, search, collapsed]);
	// 按 Esc 清空多选（有对话框等已经用掉 Esc 时不算）。
	useEffect(() => {
		if (picked.size === 0) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !event.defaultPrevented) clearPick();
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [picked.size]);
	// 点成员列表以外的地方清空多选；右键菜单、对话框这些浮层里的点击不算（菜单项要按原来的选中来操作）。
	useEffect(() => {
		if (picked.size === 0) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			if (aside.current?.contains(target)) return;
			if (target.closest('[role="menu"], [role="dialog"], [role="listbox"]')) return;
			// 对话框开着时点遮罩是取消对话框，不算点了别处。
			if (document.querySelector('[role="dialog"][data-state="open"]')) return;
			clearPick();
		};
		document.addEventListener('pointerdown', onPointerDown, true);
		return () => document.removeEventListener('pointerdown', onPointerDown, true);
	}, [picked.size]);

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
	/** 把成员移到某个分组（null：从全部分组里移出）。一个成员只在一个分组里，运行时一次做完，返回新的全部分组；多个成员时顺序发请求。 */
	const moveTo = (memberIds: readonly string[], sectionId: string | null) => void run(async () => {
		let latest: IMemberSection[] | undefined;
		try {
			for (const memberId of memberIds) latest = (await api<{ sections: IMemberSection[] }>('PUT', `/v1/members/${memberId}/section`, { sectionId })).sections;
		} finally {
			// 中途失败时，已经移过去的那些也要反映在列表里。
			if (latest) queryClient.setQueryData(queryKeys.memberSections, latest);
			else void queryClient.invalidateQueries({ queryKey: queryKeys.memberSections });
		}
	});
	/** 把成员移到以它的工作目录命名的分组，分组不存在时新建。 */
	const moveToWorkdir = (memberId: string) => void run(async () => {
		const { sections } = await api<{ sections: IMemberSection[] }>('POST', `/v1/members/${memberId}/workdir-section`);
		queryClient.setQueryData(queryKeys.memberSections, sections);
	});
	// 把成员拖到别的分组：搜索时是平铺的、一个分组都没有时也没有可放的地方，这两种情况不启用。
	const canDragMembers = !searching && sectionList.length > 0;
	const endMemberDrag = () => {
		setDragIds(undefined);
		setDropSection(undefined);
	};
	/** 开始拖成员：拖的是选中的一行时带上全部选中的成员，否则只拖这一行；dataTransfer 里也放一份（不放的话 Firefox 不会开始拖）。 */
	const startMemberDrag = (memberId: string, event: DragEvent<HTMLElement>) => {
		const ids = picked.has(memberId) ? [...picked] : [memberId];
		event.dataTransfer.effectAllowed = 'move';
		event.dataTransfer.setData(MEMBER_DRAG_TYPE, ids.join(','));
		setDragIds(ids);
		startDragCard(event, ids.length > 1 ? String(ids.length) : undefined);
	};
	/**
	 * 一个分组的成员拖放：正在拖成员时整个分组（标题和里面的行）都是放下目标。
	 * 已经在这个分组里的成员不用动；全都在时这个分组不接收（不画框，松手也不移动）。
	 */
	const memberDrop = (target: string, sectionId: string | null) => {
		if (!canDragMembers || dragIds === undefined) return undefined;
		const moving = dragIds.filter(id => (sectionsOf(id)[0]?.sectionId ?? null) !== sectionId);
		if (moving.length === 0) return undefined;
		return {
			over: dropSection === target,
			onDragOver: (event: DragEvent<HTMLElement>) => {
				event.preventDefault();
				event.dataTransfer.dropEffect = 'move';
				if (dropSection !== target) setDropSection(target);
			},
			// 在分组里的元素之间移动也会触发 dragleave，只有离开整个分组时才把框去掉。
			onDragLeave: (event: DragEvent<HTMLElement>) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropSection(current => current === target ? undefined : current);
			},
			onDrop: (event: DragEvent<HTMLElement>) => {
				event.preventDefault();
				moveTo(moving, sectionId);
				endMemberDrag();
			},
		};
	};
	const memberAction = (memberIds: readonly string[], path: string) => void run(async () => {
		try {
			for (const memberId of memberIds) await api('POST', `/v1/members/${memberId}/${path}`);
		} finally {
			// 中途失败时，已经改了的那些也要反映在列表里。
			await queryClient.invalidateQueries({ queryKey: queryKeys.members });
		}
	});
	const confirmAction = async () => {
		if (!confirm) return;
		const { action, members } = confirm;
		const done = await run(async () => {
			for (const member of members) {
				if (action === 'delete') await api('DELETE', `/v1/members/${member.memberId}`);
				else await api('POST', `/v1/members/${member.memberId}/purge`);
			}
			await queryClient.invalidateQueries({ queryKey: queryKeys.members });
		});
		if (!done) return;
		setConfirm(undefined);
		if (action === 'purge' && selectedId === members[0]?.memberId) navigate('/');
	};

	const changeStopReminder = (memberId: string, enabled: boolean) => void run(async () => {
		if (enabled && !isDesktop() && !await requestNotificationPermission()) {
			throw new Error('浏览器未允许系统通知，请先在浏览器的网站设置中允许');
		}
		const updated = await api<NonNullable<typeof notifications.data>>('PUT', `/v1/members/${memberId}/stop-reminder`, { enabled });
		queryClient.setQueryData(queryKeys.notificationSettings, updated);
	});

	const row = (member: IMember, sectionId?: string) => (
		<MemberRow
			key={`${sectionId ?? ''}:${member.memberId}`}
			member={member}
			overview={overview.data?.get(member.memberId)}
			state={states.data?.get(member.memberId)}
			pending={pendingByMember.get(member.memberId) ?? 0}
			folder={folderByMember.get(member.memberId)}
			notify={notify.has(member.memberId)}
			stopReminder={stopReminders.has(member.memberId)}
			words={words}
			selected={member.memberId === selectedId}
			picked={picked.has(member.memberId)}
			memberById={memberById}
			groupById={groupById}
			onMenu={point => {
				// 右键没选中的行：只对这一行操作，清掉原来的多选。
				if (!picked.has(member.memberId)) clearPick();
				setMenu({ point, member, sectionId });
			}}
			onClick={event => clickMember(member.memberId, event)}
			drag={canDragMembers ? { dragging: dragIds?.includes(member.memberId) ?? false, onDragStart: event => startMemberDrag(member.memberId, event), onDragEnd: endMemberDrag } : undefined}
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
					memberDrop={sectionId => memberDrop(sectionId, sectionId)}
				/>
				{unsectioned.length > 0 && (
					<Section title="未分组" count={unsectioned.length} isPath={false} open={!collapsed.includes(UNSECTIONED)} onToggle={() => toggleCollapsed(UNSECTIONED)} memberDrop={memberDrop(UNSECTIONED, null)}>
						{unsectioned.map(member => row(member))}
					</Section>
				)}
			</>
		);
	}

	const menuMember = menu && (memberById.get(menu.member.memberId) ?? menu.member);
	// 搜索时是平铺的，行上没有分组：单个成员按它实际所在的分组算。
	const menuSection = menu?.sectionId ? sectionList.find(section => section.sectionId === menu.sectionId) : menuMember ? sectionList.find(section => section.memberIds.includes(menuMember.memberId)) : undefined;
	// 菜单作用于谁：右键的是选中的一行时是全部选中的成员（按列表顺序），否则只是这一行。
	const menuTargets: readonly IMember[] = !menuMember ? [] : picked.has(menuMember.memberId) ? alive.filter(member => picked.has(member.memberId) && (!searching || matches(member))) : [menuMember];
	const single = menuTargets.length <= 1;
	const targetIds = menuTargets.map(member => member.memberId);
	// 全部目标都在同一个分组时是那个分组（都没分组时是 null），分散在几个分组时是 undefined。
	const targetSections = new Set(menuTargets.map(member => sectionsOf(member.memberId)[0]?.sectionId ?? null));
	const commonSectionId = targetSections.size === 1 ? [...targetSections][0] : undefined;
	const commonSection = commonSectionId ? sectionList.find(section => section.sectionId === commonSectionId) : undefined;
	// 「从…移除」：单个时是它所在的分组；多个时全在同一个分组才写分组名，分散在几个分组里只写「从分组移除」。
	const removeName = single ? menuSection?.name : commonSection?.name;
	const showRemove = single ? menuSection !== undefined : commonSection !== undefined || menuTargets.some(member => sectionsOf(member.memberId).length > 0);
	const aiTargets = menuTargets.filter(member => member.type === 'ai' && !member.deleted);
	const runningAi = aiTargets.filter(member => !member.paused).map(member => member.memberId);
	const pausedAi = aiTargets.filter(member => member.paused).map(member => member.memberId);
	// 成员的工作目录所在分组：已经存在时就是列表里的那个分组，这时下面的列表里不再重复列它（只对单个成员）。
	const workdirSection = menuMember?.workingDirectory ? sectionList.find(section => sameSectionName(section.name, menuMember.workingDirectory!, platform)) : undefined;
	const listedSections = single ? sectionList.filter(section => section.sectionId !== workdirSection?.sectionId) : sectionList;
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
		<aside ref={aside} className="flex min-h-0 w-full flex-1 flex-col border-r border-line bg-pane">
			<header className={clsx('flex h-12 shrink-0 items-center gap-1 border-b border-line pl-4', HEADER_RIGHT)}>
				<div className="min-w-0 flex-1">
					<SearchBox ref={input} value={search} onChange={setSearch} placeholder="搜索成员" />
				</div>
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
			<div className="flex shrink-0 items-center gap-1 px-3 pb-1 pt-2">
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
							<MenuItem key={value} role="menuitemradio" aria-checked={sort === value} onSelect={() => set({ memberSort: value })}>
								<span className="flex-1">{label}</span>
								{sort === value && <Check size={14} className="text-accent" />}
							</MenuItem>
						))}
					</MenuContent>
				</DropdownMenu.Root>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto pb-2" onClick={event => { if (event.target === event.currentTarget && picked.size > 0) clearPick(); }}>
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
							<DeletedMemberRow key={member.memberId} member={member} words={words} selected={member.memberId === selectedId} onMenu={point => { clearPick(); setMenu({ point, member }); }} />
						))}
					</Section>
				)}
			</div>

			<PointMenu point={menu?.point} onClose={() => setMenu(undefined)}>
				{menuMember && single && <CopyMenuItems reference={memberReference(menuMember)} id={menuMember.memberId} />}
				{menuMember && single && <MenuSeparator />}
				{menuMember && !menuMember.deleted && (
					<>
						{single && <MenuItem onSelect={() => openMemberDialog({ kind: 'settings', memberId: menuMember.memberId })}><Settings size={15} />设置</MenuItem>}
						{single && <MenuItem onSelect={() => navigate(entry(menuMember.memberId))}><Eye size={15} />切换到 TA 的视角</MenuItem>}
						{single && menuMember.type === 'ai' && (
							<MenuItem onSelect={() => openMemberDialog({ kind: 'newAi', templateMemberId: menuMember.memberId })}><UserPlus size={15} />以此成员为模板新建成员</MenuItem>
						)}
						<DropdownMenu.Sub>
							<DropdownMenu.SubTrigger className={clsx(MENU_ITEM_CLASS, 'data-[state=open]:bg-hover')}>
								<FolderInput size={15} /><span className="flex-1">移动到分组</span><ChevronRight size={14} className="text-fg-3" />
							</DropdownMenu.SubTrigger>
							<DropdownMenu.Portal>
								<DropdownMenu.SubContent sideOffset={4} className="menu-panel max-h-[60vh] min-w-44 max-w-72">
									{/* 一个成员只在一个分组里：所在的分组打勾，点别的分组就移过去，点已打勾的不做事。多选时都在同一个分组才打勾。 */}
									<DropdownMenu.RadioGroup
										value={commonSectionId ?? ''}
										onValueChange={value => {
											if (value === WORKDIR_SECTION) moveToWorkdir(menuMember.memberId);
											else if (value !== commonSectionId) moveTo(targetIds, value);
										}}
									>
										{single && menuMember.workingDirectory && (
											<DropdownMenu.RadioItem value={workdirSection?.sectionId ?? WORKDIR_SECTION} className={MENU_ITEM_CLASS}>
												<MenuCheck /><span className="truncate">工作目录所在分组</span>
											</DropdownMenu.RadioItem>
										)}
										{single && menuMember.workingDirectory && listedSections.length > 0 && <MenuSeparator />}
										{listedSections.map(section => (
											<DropdownMenu.RadioItem key={section.sectionId} value={section.sectionId} className={MENU_ITEM_CLASS}>
												<MenuCheck /><SectionName name={section.name} isPath={isDirectorySection(section.name)} />
											</DropdownMenu.RadioItem>
										))}
									</DropdownMenu.RadioGroup>
									{(listedSections.length > 0 || (single && menuMember.workingDirectory)) && <MenuSeparator />}
									<MenuItem onSelect={() => openMemberDialog({ kind: 'newSection', addMemberIds: targetIds })}><span className="size-4" />新建分组…</MenuItem>
								</DropdownMenu.SubContent>
							</DropdownMenu.Portal>
						</DropdownMenu.Sub>
						{/* 分组名放不下时从左边省略，整行不折行：否则「移除」两个字会被挤到下一行。 */}
						{showRemove && (
							<MenuItem className="max-w-72" onSelect={() => moveTo(targetIds, null)}><X size={15} />{removeName !== undefined
								? <span className="flex min-w-0 items-center whitespace-nowrap">从「<SectionName name={removeName} icon={false} isPath={isDirectorySection(removeName)} />」移除</span>
								: <span>从分组移除</span>}</MenuItem>
						)}
						{aiTargets.length > 0 && (
							<>
								<MenuSeparator />
								{single && menuMember.type === 'ai' && (
									<DropdownMenu.CheckboxItem className={MENU_ITEM_CLASS} checked={stopReminders.has(menuMember.memberId)}
										disabled={busy || !notifications.data} onCheckedChange={enabled => changeStopReminder(menuMember.memberId, enabled)}>
										<Bell size={15} aria-hidden /><span className="flex-1">停止后提醒</span>
										<DropdownMenu.ItemIndicator><Check size={14} aria-hidden /></DropdownMenu.ItemIndicator>
									</DropdownMenu.CheckboxItem>
								)}
								{runningAi.length > 0 && <MenuItem onSelect={() => memberAction(runningAi, 'pause')}><Pause size={15} />暂停</MenuItem>}
								{pausedAi.length > 0 && <MenuItem onSelect={() => memberAction(pausedAi, 'resume')}><Play size={15} />恢复运行</MenuItem>}
								<MenuItem className="text-danger" onSelect={() => setConfirm({ action: 'delete', members: aiTargets })}><Trash2 size={15} />删除</MenuItem>
							</>
						)}
					</>
				)}
				{menuMember?.deleted && (
					<>
						<MenuItem onSelect={() => memberAction([menuMember.memberId], 'restore')}><ArchiveRestore size={15} />恢复</MenuItem>
						<MenuItem className="text-danger" onSelect={() => setConfirm({ action: 'purge', members: [menuMember] })}><Trash2 size={15} />彻底删除</MenuItem>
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
				title={!confirm ? '' : confirm.action === 'purge' ? `彻底删除 ${confirm.members[0]?.name ?? ''}？` : confirm.members.length === 1 ? `删除 ${confirm.members[0]?.name ?? ''}？` : `删除 ${confirm.members.length} 个成员？`}
				detail={confirm?.action === 'purge' ? PURGE_DETAIL : confirm && confirm.members.length > 1 ? DELETE_MANY_DETAIL : DELETE_DETAIL}
				confirmLabel={confirm?.action === 'purge' ? '彻底删除' : '删除'}
				busy={busy}
				error={confirm ? error : undefined}
				onConfirm={() => void confirmAction()}
			/>
		</aside>
	);
}

/** 分组：标题可以折叠、右键改名删除、拖动调整先后。 */
function SectionList({ sections, membersOf, hideEmpty, collapsed, onToggle, onMove, onMenu, isPath, renderRow, memberDrop }: {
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
	/** 拖成员时这个分组的放下目标；没在拖或拖回原分组时返回 undefined。 */
	memberDrop: (sectionId: string) => ISectionMemberDrop | undefined;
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
			memberDrop={memberDrop(section.sectionId)}
			drag={{
				dropMark: dragging === undefined ? undefined : dropBefore === section.sectionId ? 'before' : dropBefore === null && index === shown.length - 1 ? 'after' : undefined,
				onDragStart: event => {
					event.dataTransfer.effectAllowed = 'move';
					event.dataTransfer.setData('text/plain', section.sectionId);
					setDragging(section.sectionId);
					startDragCard(event);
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

/** 拖成员时一个分组的放下目标：over 是指针现在是不是在这个分组上。 */
interface ISectionMemberDrop {
	readonly over: boolean;
	readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
	readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
	readonly onDrop: (event: DragEvent<HTMLElement>) => void;
}

/** 一组成员：标题左边是折叠箭头和名字（名字是路径时带目录图标），右边写「N 人」；点标题折叠。给了 onMenu 时标题上右键、长按有菜单，给了 drag 时可以拖动。给了 memberDrop 时可以放拖来的成员，指针在上面时整块画虚线框。 */
function Section({ title, count, plainCount = false, isPath, open, onToggle, onMenu, drag, memberDrop, children }: {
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
	memberDrop?: ISectionMemberDrop;
	children: ReactNode;
}) {
	const trigger = useMenuTrigger(point => onMenu?.(point));
	return (
		<section className="relative mt-1" {...(memberDrop ? { onDragOver: memberDrop.onDragOver, onDragLeave: memberDrop.onDragLeave, onDrop: memberDrop.onDrop } : {})}>
			{memberDrop?.over && <span aria-hidden className="pointer-events-none absolute -inset-y-0.5 inset-x-1 z-10 rounded-lg border-2 border-dashed border-accent bg-accent-soft" />}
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
