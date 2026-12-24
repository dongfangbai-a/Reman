import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	isPerspectiveConversationPath,
	perspectiveIdFromPath,
	planRevealNavigation,
	rememberTimelineForMembers,
	residualTimelineToClear,
	restoreTimelineOnNavigate,
	type IRevealPreferences,
} from './navigation.ts';

const PATH = '/as/M_1/group/G_1';
const CLOSED: IRevealPreferences = { timelineOpen: false, workbenchOpen: false, overviewOpen: false, workbenchMaximized: false };
const TIMELINE: IRevealPreferences = { ...CLOSED, timelineOpen: true };

test('视角页对话地址：只认 /as/:id/(direct|group)/:target，不认视角首页；能取出视角成员 ID', () => {
	assert.equal(isPerspectiveConversationPath('/as/M_1/group/G_1'), true);
	assert.equal(isPerspectiveConversationPath('/as/M_1/direct/M_2'), true);
	assert.equal(isPerspectiveConversationPath('/as/M_1'), false);
	assert.equal(isPerspectiveConversationPath('/as/M_1/group/G_1/extra'), false);
	assert.equal(isPerspectiveConversationPath('/members/M_1'), false);
	assert.equal(perspectiveIdFromPath('/as/M_1/group/G_1'), 'M_1');
	assert.equal(perspectiveIdFromPath('/as/M_1'), 'M_1');
	assert.equal(perspectiveIdFromPath('/members/M_1'), undefined);
});

test('离开视角页去成员页：只在覆盖布局、离开具体对话且开着时间线时记下来', () => {
	assert.deepEqual(rememberTimelineForMembers('perspective', 'members', PATH, true, true), { pathname: PATH, open: true });
	// 停靠布局不关也不记。
	assert.equal(rememberTimelineForMembers('perspective', 'members', PATH, true, false), undefined);
	assert.equal(rememberTimelineForMembers('perspective', 'members', PATH, false, true), undefined);
	assert.equal(rememberTimelineForMembers('perspective', 'members', '/as/M_1', true, true), undefined);
	assert.equal(rememberTimelineForMembers('perspective', 'perspective', PATH, true, true), undefined);
	assert.equal(rememberTimelineForMembers('members', 'perspective', PATH, true, true), undefined);
});

test('从成员页回同一视角同一对话才恢复；有未读或打开过工作台/概况时不恢复', () => {
	const remembered = { pathname: PATH, open: true };
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', PATH, remembered, false), true);
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', PATH, remembered, true), false);
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', PATH, remembered, false, true), false);
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', PATH, undefined, false), false);
});

test('回视角首页、另一视角/对话、页内换对话和从设置页回来都不恢复', () => {
	const remembered = { pathname: PATH, open: true };
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', '/as/M_1', remembered, false), false);
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', '/as/M_2/group/G_1', remembered, false), false);
	assert.equal(restoreTimelineOnNavigate('members', 'perspective', '/as/M_1/group/G_2', remembered, false), false);
	assert.equal(restoreTimelineOnNavigate('perspective', 'perspective', '/as/M_1/group/G_2', remembered, false), false);
	assert.equal(restoreTimelineOnNavigate('settings', 'perspective', PATH, remembered, false), false);
});

test('成员页上残留的时间线：停靠布局保留到进视角页，覆盖布局才收掉', () => {
	assert.equal(residualTimelineToClear('members', true, false), false);
	assert.equal(residualTimelineToClear('members', true, true), true);
	assert.equal(residualTimelineToClear('members', false, true), false);
	assert.equal(residualTimelineToClear('perspective', true, true), false);
});

test('停靠布局：离开不关时间线，回同一对话（即使有未读）、另一对话或视角首页都保持原样', () => {
	const leave = planRevealNavigation({
		fromPage: 'perspective', toPage: 'members', fromPathname: PATH, toPathname: '/members/M_1',
		preferences: TIMELINE, remembered: undefined, unreadDestination: false, covered: false,
	});
	assert.deepEqual(leave, { remembered: undefined, change: undefined });
	for (const [toPathname, unreadDestination] of [[PATH, true], ['/as/M_1/group/G_2', false], ['/as/M_1', false], ['/as/M_2/group/G_1', false]] as const) {
		const back = planRevealNavigation({
			fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname,
			preferences: TIMELINE, remembered: leave.remembered, unreadDestination, covered: false,
		});
		assert.deepEqual(back, { remembered: undefined, change: undefined });
	}
});

test('覆盖布局：离开时关掉并记下，回同一对话恢复；有未读或换目标不恢复', () => {
	const leave = planRevealNavigation({
		fromPage: 'perspective', toPage: 'members', fromPathname: PATH, toPathname: '/members/M_1',
		preferences: TIMELINE, remembered: undefined, unreadDestination: false, covered: true,
	});
	assert.deepEqual(leave.remembered, { pathname: PATH, open: true });
	assert.deepEqual(leave.change, { timelineOpen: false, workbenchOpen: false, overviewOpen: false, workbenchMaximized: false });
	const back = planRevealNavigation({
		fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname: PATH,
		preferences: CLOSED, remembered: leave.remembered, unreadDestination: false, covered: false,
	});
	assert.deepEqual(back, { remembered: undefined, change: { timelineOpen: true } });
	const unread = planRevealNavigation({
		fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname: PATH,
		preferences: CLOSED, remembered: leave.remembered, unreadDestination: true, covered: false,
	});
	assert.deepEqual(unread, { remembered: undefined, change: undefined });
	const other = planRevealNavigation({
		fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname: '/as/M_1/group/G_2',
		preferences: CLOSED, remembered: leave.remembered, unreadDestination: false, covered: false,
	});
	assert.deepEqual(other, { remembered: undefined, change: undefined });
});

test('成员页开了工作台：停靠回来留在工作台，覆盖回来按覆盖规则收起，都不会被恢复的时间线顶掉', () => {
	const leave = planRevealNavigation({
		fromPage: 'perspective', toPage: 'members', fromPathname: PATH, toPathname: '/members/M_1',
		preferences: TIMELINE, remembered: undefined, unreadDestination: false, covered: true,
	});
	// 覆盖布局：成员页打开工作台（workbenchOpen: true, timelineOpen: false），回来时覆盖规则收起。
	const workbench: IRevealPreferences = { ...CLOSED, workbenchOpen: true };
	const overlayBack = planRevealNavigation({
		fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname: PATH,
		preferences: workbench, remembered: leave.remembered, unreadDestination: false, covered: true,
	});
	assert.deepEqual(overlayBack, { remembered: undefined, change: { timelineOpen: false, workbenchOpen: false, overviewOpen: false, workbenchMaximized: false } });
	// 窗口变宽成停靠：不恢复时间线，工作台留着。
	const dockedBack = planRevealNavigation({
		fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname: PATH,
		preferences: workbench, remembered: leave.remembered, unreadDestination: false, covered: false,
	});
	assert.deepEqual(dockedBack, { remembered: undefined, change: undefined });
	// 停靠布局离开时本就没记，回来也不碰工作台。
	const dockedWorkbench = planRevealNavigation({
		fromPage: 'members', toPage: 'perspective', fromPathname: '/members/M_1', toPathname: PATH,
		preferences: workbench, remembered: undefined, unreadDestination: false, covered: false,
	});
	assert.deepEqual(dockedWorkbench, { remembered: undefined, change: undefined });
});

test('成员页内部导航保留记下的时间线；开了工作台或概况后不再保留', () => {
	const remembered = { pathname: PATH, open: true };
	const internal = planRevealNavigation({
		fromPage: 'members', toPage: 'members', fromPathname: '/members/M_1', toPathname: '/members/M_2',
		preferences: CLOSED, remembered, unreadDestination: false, covered: false,
	});
	assert.deepEqual(internal, { remembered, change: undefined });
	const opened = planRevealNavigation({
		fromPage: 'members', toPage: 'members', fromPathname: '/members/M_1', toPathname: '/members/M_2',
		preferences: { ...CLOSED, overviewOpen: true }, remembered, unreadDestination: false, covered: false,
	});
	assert.deepEqual(opened, { remembered: undefined, change: undefined });
});
