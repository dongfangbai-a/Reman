import { useQueryClient } from '@tanstack/react-query';
import { Suspense, useEffect, useLayoutEffect, useRef } from 'react';
import { matchPath, Navigate, Outlet, useLocation, useMatch, useNavigate } from 'react-router';
import { api } from '../api/client.ts';
import { queryKeys } from '../api/keys.ts';
import { useMembers } from '../api/queries.ts';
import { useTerminals } from '../api/system.ts';
import { useSearchFocus } from '../chat/searchFocus.ts';
import { isPhone, useIsPhone } from '../lib/media.ts';
import { perspectiveIdFromPath, planRevealNavigation, residualTimelineToClear, type IRememberedTimeline } from './navigation.ts';
import { MemberList } from '../members/MemberList.tsx';
import { MemberSettingsDialog } from '../members/MemberSettingsDialog.tsx';
import { NewHumanDialog, SectionNameDialog } from '../members/NewDialogs.tsx';
import { useBrowserNotifications } from '../notifications.ts';
import { useNotifyUnread, useTrackUnreadJump, useUnreadHumans } from '../perspective/notifyHumans.ts';
import { PerspectiveProvider } from '../perspective/perspective.tsx';
import { PerspectiveList } from '../perspective/PerspectiveList.tsx';
import { SettingsList } from '../settings/SettingsList.tsx';
import { usePreferences } from '../stores.ts';
import { CenteredMessage } from '../ui/CenteredMessage.tsx';
import { ErrorBoundary } from '../ui/ErrorBoundary.tsx';
import { useUnseenTerminals } from '../workbench/tabs.ts';
import { ConnectionBanner } from './ConnectionBanner.tsx';
import { FunctionArea, FunctionPanel, type WideKind } from './FunctionArea.tsx';
import { IconBar } from './IconBar.tsx';
import { NoticeBanner } from './NoticeBanner.tsx';
import { PanelToggles, togglesSpace, togglesWidth } from './PanelToggles.tsx';
import { CENTER_MIN_WIDTH, fitPanes, ICON_BAR_WIDTH, LIST_WIDTH, type Page, pageOf, useWindowWidth, WIDE_WIDTH } from './panes.ts';
import { ResizeHandle } from './ResizeHandle.tsx';
import { openMemberDialog, useMemberDialog } from './uiState.ts';

/**
 * 整体布局：图标栏、列表栏、中间、右侧功能区，右上角是功能区的开关。视角页的地址里有视角成员，这里给整页提供视角。
 * 手机上图标栏在底部，列表和内容一次只显示一个，功能区各自整屏。
 */
export function Shell() {
	const { pathname } = useLocation();
	const page = pageOf(pathname);
	const match = useMatch('/as/:perspectiveId/*');
	const members = useMembers();
	const perspectiveId = match?.params.perspectiveId;
	const perspective = perspectiveId ? members.data?.find(member => member.memberId === perspectiveId && !member.purged) : undefined;
	useEffect(() => {
		if (perspective) usePreferences.getState().set({ perspectiveId: perspective.memberId });
	}, [perspective?.memberId]);
	useRememberLocation(page, pathname, perspective?.memberId, match?.params['*'] ?? '');
	useTrackUnreadJump(page === 'perspective' ? perspective?.memberId : undefined);
	const unreadHumans = useUnreadHumans();
	useUnreadTitle();
	useBrowserNotifications();
	useSearchShortcut(page);
	useTrackTerminals();
	const panesPage = perspective || page !== 'perspective' ? page : 'members';
	useRevealCenterOnNavigate(panesPage, unreadHumans);

	if (perspectiveId && members.isSuccess && !perspective) return <Navigate to="/as" replace />;
	// 全面屏横屏时刘海那一侧不压内容；没有刘海时这两个值是 0。
	const content = (
		<div className="flex h-full flex-col overflow-hidden pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
			<ConnectionBanner />
			<NoticeBanner />
			<Panes page={panesPage} pathname={pathname} />
			<MemberDialogs />
		</div>
	);
	return perspective ? <PerspectiveProvider perspective={perspective}>{content}</PerspectiveProvider> : content;
}

function Panes({ page, pathname }: { page: Page; pathname: string }) {
	const phone = useIsPhone();
	const windowWidth = useWindowWidth();
	const listWidth = usePreferences(state => state.listWidth);
	const listCollapsed = usePreferences(state => state.listCollapsed);
	const wideWidth = usePreferences(state => state.wideWidth);
	const overviewWidth = usePreferences(state => state.overviewWidth);
	const workbenchOpen = usePreferences(state => state.workbenchOpen);
	const timelineOpen = usePreferences(state => state.timelineOpen);
	const overviewOpen = usePreferences(state => state.overviewOpen);
	const workbenchMaximized = usePreferences(state => state.workbenchMaximized);
	const set = usePreferences(state => state.set);
	const listPane = useRef<HTMLDivElement>(null);
	const wide = wideOf(page, workbenchOpen, timelineOpen);
	const toggles = togglesWidth(page);

	if (phone) {
		const panel = overviewOpen ? 'overview' : wide;
		return (
			<div className="flex min-h-0 flex-1 flex-col-reverse">
				<IconBar page={page} />
				<div className="relative min-h-0 flex-1 bg-page" style={togglesSpace(toggles)}>
					{isListHome(pathname) ? <div className="flex h-full"><ListContent page={page} /></div> : <Center pathname={pathname} />}
					{panel && <div className="absolute inset-0 z-20 flex flex-col bg-page"><FunctionPanel kind={panel} page={page} /></div>}
					<PanelToggles page={page} />
				</div>
			</div>
		);
	}

	const list = listCollapsed ? 0 : listWidth;
	const overview = overviewOpen ? overviewWidth : 0;
	// 工作台最大化只在常规布局放得下时生效：放不下时工作台本来就顶替中间（和最大化一样），不另算一套更窄的布局。
	const maximized = wide === 'workbench' && workbenchMaximized && fitPanes(windowWidth, { list, wide: wideWidth, overview }).docked;
	const layout = fitPanes(
		windowWidth,
		{ list, wide: wide && !maximized ? wideWidth : 0, overview },
		maximized ? WIDE_WIDTH.min : CENTER_MIN_WIDTH,
	);
	const functionShown = !!wide || layout.overview > 0;
	// 宽的那一栏顶替中间：工作台最大化，或者窗口放不下中间的最窄宽度（宽的那一栏占中间的位置，中间不渲染）。
	const replaced = maximized || (!!wide && !layout.docked);
	// 列表栏最宽：顶替中间时给宽的那一栏留最窄宽度；占栏时中间留够最窄宽度，占栏的功能区也算上。
	const listMax = Math.min(LIST_WIDTH.max, windowWidth - ICON_BAR_WIDTH - (replaced ? WIDE_WIDTH.min : CENTER_MIN_WIDTH) - (replaced ? layout.overview : layout.docked ? layout.wide + layout.overview : 0));
	return (
		<div className="relative flex min-h-0 flex-1">
			<IconBar page={page} />
			{layout.list > 0 && (
				<>
					<div ref={listPane} style={{ width: layout.list, ...togglesSpace(0) }} className="flex min-h-0 shrink-0">
						<ListContent page={page} />
					</div>
					{listMax > LIST_WIDTH.min && (
						<ResizeHandle
							pane={listPane}
							width={layout.list}
							min={LIST_WIDTH.min}
							max={listMax}
							defaultWidth={LIST_WIDTH.default}
							grow="right"
							label="调整列表栏宽度"
							onResize={width => set({ listWidth: width })}
						/>
					)}
				</>
			)}
			{!replaced && (
				<main className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-page" style={togglesSpace(functionShown && layout.docked ? 0 : toggles)}>
					<Center pathname={pathname} />
				</main>
			)}
			<FunctionArea page={page} layout={layout} wide={wide} maximized={maximized} windowWidth={windowWidth} toggles={toggles} />
			<PanelToggles page={page} />
		</div>
	);
}

/** 宽的那一栏放什么：视角页开着时间线时是时间线，否则开着工作台时是工作台。 */
function wideOf(page: Page, workbenchOpen: boolean, timelineOpen: boolean): WideKind | undefined {
	return page === 'perspective' && timelineOpen ? 'timeline' : workbenchOpen ? 'workbench' : undefined;
}

/**
 * 功能区是不是盖在中间上：手机上开着就是整屏盖着；电脑上按常态（不算最大化）的宽度放不下中间的最窄宽度时，从右边滑出盖着。
 * 读的是现在的设置和窗口宽度，和 Panes 的算法一样。
 */
function coversCenter(page: Page, timeline = usePreferences.getState().timelineOpen): boolean {
	const { workbenchOpen, overviewOpen, listCollapsed, listWidth, wideWidth, overviewWidth } = usePreferences.getState();
	const wide = wideOf(page, workbenchOpen, timeline);
	if (!wide && !overviewOpen) return false;
	if (isPhone()) return true;
	return !fitPanes(window.innerWidth, { list: listCollapsed ? 0 : listWidth, wide: wide ? wideWidth : 0, overview: overviewOpen ? overviewWidth : 0 }).docked;
}

function Center({ pathname }: { pathname: string }) {
	return (
		// 换页面后重新渲染，一个页面出错不影响去别的页面。
		<ErrorBoundary key={pathname}>
			<Suspense fallback={<CenteredMessage title="正在加载…" />}>
				<Outlet />
			</Suspense>
		</ErrorBoundary>
	);
}

function ListContent({ page }: { page: Page }) {
	if (page === 'members') return <MemberList />;
	if (page === 'perspective') return <PerspectiveList />;
	return <SettingsList />;
}

/** 手机上只显示列表的地址：点开一项才进入内容。 */
function isListHome(pathname: string): boolean {
	return pathname === '/' || pathname === '/settings' || !!matchPath('/as/:perspectiveId', pathname);
}

/** 各页都能打开的成员弹窗：成员设置、新建 AI 成员、新建真人、新建分组。 */
function MemberDialogs() {
	const dialog = useMemberDialog(state => state.dialog);
	const members = useMembers();
	const queryClient = useQueryClient();
	const close = (open: boolean) => {
		if (!open) openMemberDialog(undefined);
	};
	if (!dialog) return null;
	switch (dialog.kind) {
		case 'settings': {
			const member = members.data?.find(item => item.memberId === dialog.memberId);
			return member ? <MemberSettingsDialog key={member.memberId} member={member} open onOpenChange={close} /> : null;
		}
		case 'newAi':
			return <MemberSettingsDialog key={`${dialog.directory ?? ''}|${dialog.templateMemberId ?? ''}`} open onOpenChange={close} directory={dialog.directory} templateMemberId={dialog.templateMemberId} onCreated={dialog.onCreated} />;
		case 'newHuman':
			return <NewHumanDialog open onOpenChange={close} />;
		case 'newSection':
			return (
				<SectionNameDialog
					open
					onOpenChange={close}
					title="新建分组"
					submitLabel="新建"
					onSubmit={async name => {
						// 从成员的菜单里新建时，建好就把成员移进来（一个成员只在一个分组里）：第一个随新建一起放，其余的接着移。
						const memberIds = dialog.addMemberIds ?? [];
						try {
							const { section } = await api<{ section: { sectionId: string } }>('POST', '/v1/member-sections', memberIds.length > 0 ? { name, memberId: memberIds[0] } : { name });
							for (const memberId of memberIds.slice(1)) await api('PUT', `/v1/members/${memberId}/section`, { sectionId: section.sectionId });
						} finally {
							// 中途失败时分组已经建好、前面的成员已移进去：刷新列表，免得再点「新建」撞同名。
							await queryClient.invalidateQueries({ queryKey: queryKeys.memberSections });
						}
					}}
				/>
			);
	}
}

/** Ctrl+K（Mac 上 ⌘K）聚焦列表栏的搜索框：成员页搜成员，视角页搜对话和消息；设置页里去成员页搜。 */
function useSearchShortcut(page: Page): void {
	const navigate = useNavigate();
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'k') return;
			// 终端里的 Ctrl+K 留给终端。
			if (event.target instanceof Element && event.target.closest('.xterm')) return;
			event.preventDefault();
			usePreferences.getState().set({ listCollapsed: false });
			if (page === 'settings') navigate('/');
			useSearchFocus.getState().request();
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [page, navigate]);
}

/** 标签页标题带上要提醒的真人的未读加起来。 */
function useUnreadTitle(): void {
	const unread = useNotifyUnread();
	useEffect(() => {
		document.title = unread > 0 ? `(${unread}) Reman` : 'Reman';
	}, [unread]);
}

/**
 * 点了要在中间显示的东西（成员、对话、设置页这类）时让中间露出来，不然中间被藏着、盖着，看上去就是点了没反应：
 * - 中间被挡着（窗口放不下中间最窄宽度时宽的那一栏顶替中间、只有概况栏时它浮在中间上、手机上整屏）时，几栏一起收起，等于用右上角的开关关掉。
 *   例外：覆盖布局下视角页 → 成员页时把时间线打开状态先关掉并记在内存里，从成员页回到同一视角同一对话时在首次绘制前恢复
 *   （目标视角有未读、或离开期间打开过工作台/概况时不恢复）；停靠布局不关、不记、不恢复（见 planRevealNavigation）。
 * - 工作台最大化时恢复常态；恢复后放不下、要盖在中间上时，按上一条收起。
 * - 各栏占一栏、中间露着时不动。
 * 看的是有没有跳转（location.key 每次跳转都变），不是地址变没变：点现在开着的那个也算。
 * 页面加载时自己做的跳转（重定向）不算：那时使用者还没在页面上点过、按过键，刷新后保持原样。
 */
function useRevealCenterOnNavigate(page: Page, unreadPerspectives: readonly string[]): void {
	const { key, pathname } = useLocation();
	const previous = useRef({ key, page, pathname });
	const rememberedTimeline = useRef<IRememberedTimeline | undefined>(undefined);
	const unreadNow = useRef(unreadPerspectives);
	unreadNow.current = unreadPerspectives;
	useLayoutEffect(() => {
		const from = previous.current;
		previous.current = { key, page, pathname };
		const preferences = usePreferences.getState();
		if (from.key === key) {
			// 非视角页上残留的 timelineOpen 只在它会盖住中间的布局里收掉；停靠布局保留，刷新后进视角页时间线仍在。
			if (residualTimelineToClear(pageOf(pathname), preferences.timelineOpen, coversCenter('perspective', true))) preferences.set({ timelineOpen: false });
			return;
		}
		if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
		const covered = coversCenter(from.page) || coversCenter(page);
		const unreadDestination = page === 'perspective' && unreadNow.current.includes(perspectiveIdFromPath(pathname) ?? '');
		const plan = planRevealNavigation({
			fromPage: from.page, toPage: page, fromPathname: from.pathname, toPathname: pathname,
			preferences, remembered: rememberedTimeline.current, unreadDestination, covered,
		});
		rememberedTimeline.current = plan.remembered;
		if (plan.change) preferences.set(plan.change);
	}, [key, page, pathname]);
}

/**
 * 记下每个页面上次的位置，从图标栏切回来时回到这里（见 IconBar）：成员页记地址，只记首页和 AI 成员的时间线（真人的会跳到视角页）；
 * 视角页每个视角记打开的对话，回到这个视角的首页时去掉。
 */
function useRememberLocation(page: Page, pathname: string, perspectiveId: string | undefined, rest: string): void {
	const members = useMembers();
	const memberId = /^\/members\/([^/]+)$/.exec(pathname)?.[1];
	const memberType = memberId ? members.data?.find(member => member.memberId === memberId)?.type : undefined;
	useEffect(() => {
		if (page !== 'members' || (memberId ? memberType !== 'ai' : pathname !== '/')) return;
		usePreferences.getState().set({ membersPath: pathname });
	}, [page, pathname, memberId, memberType]);
	useEffect(() => {
		if (!perspectiveId) return;
		const { perspectiveConversations: remembered, set } = usePreferences.getState();
		const conversation = /^(direct|group)\/[^/]+$/.test(rest) ? rest : undefined;
		if (remembered[perspectiveId] === conversation) return;
		const next = { ...remembered };
		if (conversation) next[perspectiveId] = conversation;
		else delete next[perspectiveId];
		set({ perspectiveConversations: next });
	}, [perspectiveId, rest]);
}

/** 记下 AI 新开、还没看过的终端：打开页面时已有的都算看过。 */
function useTrackTerminals(): void {
	const terminals = useTerminals();
	useEffect(() => {
		if (!terminals.data) return;
		const { known, unseen } = useUnseenTerminals.getState();
		const ids = new Set(terminals.data.map(terminal => terminal.terminalId));
		if (!known) {
			useUnseenTerminals.setState({ known: ids });
			return;
		}
		const fresh = terminals.data.filter(terminal => !known.has(terminal.terminalId) && terminal.createdBy !== null).map(terminal => terminal.terminalId);
		// 已经没有了的终端不再算没看过。
		const nextUnseen = new Set([...unseen, ...fresh].filter(id => ids.has(id)));
		useUnseenTerminals.setState({ known: new Set([...known, ...ids]), unseen: nextUnseen });
	}, [terminals.data]);
}
