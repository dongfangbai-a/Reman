import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitPanes, resizeWithin } from './panes.ts';

// 图标栏 56，列表栏 220–320，中间至少 440，宽的那一栏至少 360、不设上限，概况栏 280–480。
test('放得下时用拖出来的宽度，超出范围的按最窄、最宽算；没打开的栏是 0', () => {
	assert.deepEqual(fitPanes(1800, { list: 300, wide: 560, overview: 320 }), { list: 300, wide: 560, overview: 320, docked: true });
	assert.deepEqual(fitPanes(3000, { list: 100, wide: 2000, overview: 100 }), { list: 220, wide: 2000, overview: 280, docked: true });
	assert.deepEqual(fitPanes(3000, { list: 420, wide: 300, overview: 600 }), { list: 320, wide: 360, overview: 480, docked: true });
	assert.deepEqual(fitPanes(1600, { list: 300, wide: 0, overview: 0 }), { list: 300, wide: 0, overview: 0, docked: true });
});

test('窗口变窄时依次挤概况栏、宽的那一栏、列表栏，还放不下时宽的那一栏顶替中间', () => {
	// 1600 - 56 - 440 - 300 - 560 = 244：概况栏 320 挤到最窄 280 还多 36，宽的那一栏挤到 524。
	assert.deepEqual(fitPanes(1600, { list: 300, wide: 560, overview: 320 }), { list: 300, wide: 524, overview: 280, docked: true });
	// 1400 - 56 - 440 = 904：概况栏 280、宽的那一栏 360，列表栏挤到 264。
	assert.deepEqual(fitPanes(1400, { list: 300, wide: 560, overview: 320 }), { list: 264, wide: 360, overview: 280, docked: true });
	// 1300：都挤到最窄也放不下，宽的那一栏顶替中间；宽度就是剩下的，不按拖出来的宽度算，概况栏保持 320。
	assert.deepEqual(fitPanes(1300, { list: 300, wide: 560, overview: 320 }), { list: 300, wide: 624, overview: 320, docked: false });
	// 700：连顶替中间也留不出宽的那一栏的最窄宽度，概况栏、列表栏压到最窄，剩下的 144 给它。
	assert.deepEqual(fitPanes(700, { list: 300, wide: 560, overview: 320 }), { list: 220, wide: 144, overview: 280, docked: false });
});

test('默认桌面窗口放不下中间和工作台并排时，工作台顶替中间，列表栏和概况栏保留', () => {
	// 1272 - 56 = 1216：工作台 608，列表栏 288、概况栏 320 都不动，中间隐藏。
	assert.deepEqual(fitPanes(1272, { list: 288, wide: 788, overview: 320 }), { list: 288, wide: 608, overview: 320, docked: false });
	// 顶替中间时不看拖出来的宽栏宽度。
	assert.deepEqual(fitPanes(1272, { list: 288, wide: 300, overview: 320 }), { list: 288, wide: 608, overview: 320, docked: false });
	// 概况栏拖宽到 400，工作台让到 528；拖到最宽 480，工作台 448。
	assert.deepEqual(fitPanes(1272, { list: 288, wide: 788, overview: 400 }), { list: 288, wide: 528, overview: 400, docked: false });
	assert.deepEqual(fitPanes(1272, { list: 288, wide: 788, overview: 480 }), { list: 288, wide: 448, overview: 480, docked: false });
	// 没有概况栏时 1272 够占栏：中间 440，工作台 488。
	assert.deepEqual(fitPanes(1272, { list: 288, wide: 788, overview: 0 }), { list: 288, wide: 488, overview: 0, docked: true });
	// 900：概况栏挤到 280、列表栏挤到 220，工作台 344。
	assert.deepEqual(fitPanes(900, { list: 288, wide: 788, overview: 320 }), { list: 220, wide: 344, overview: 280, docked: false });
});

test('只有概况栏、放不下中间时概况栏浮在中间上', () => {
	// 900 - 56 = 844：中间要 440 放不下，列表栏 288 不动，概况栏 320 浮在右边。
	assert.deepEqual(fitPanes(900, { list: 288, wide: 0, overview: 320 }), { list: 288, wide: 0, overview: 320, docked: false });
});

test('终端最大化时中间隐藏，只给终端留最窄宽度', () => {
	assert.deepEqual(fitPanes(1200, { list: 300, wide: 0, overview: 320 }, 360), { list: 300, wide: 0, overview: 320, docked: true });
});

test('宽的那一栏不设上限：大窗口里也能拖到中间只剩最窄宽度', () => {
	// 2560 - 56 - 288 - 440 = 1776，两边都是同样的 440。
	assert.deepEqual(fitPanes(2560, { list: 288, wide: 1776, overview: 0 }), { list: 288, wide: 1776, overview: 0, docked: true });
	assert.deepEqual(fitPanes(1920, { list: 288, wide: 1136, overview: 0 }), { list: 288, wide: 1136, overview: 0, docked: true });
});

test('拖宽一栏：先用空着的，再挤另一栏到它的最窄；往回拖另一栏跟着回来，但不比开始时宽', () => {
	const overview = { min: 280, max: 480 };
	// 两栏最多 1200，工作台 800：概况栏 320 → 400 用空着的 80，工作台不动。
	assert.deepEqual(resizeWithin(400, overview, 1200, { width: 800, min: 360 }), [400, 800]);
	// 空着的没有了，概况栏拉到 450，工作台让出 50。
	assert.deepEqual(resizeWithin(450, overview, 1200, { width: 800, min: 360 }), [450, 750]);
	// 概况栏自己最宽 480。
	assert.deepEqual(resizeWithin(700, overview, 1200, { width: 800, min: 360 }), [480, 720]);
	// 另一栏挤到它的最窄 360 为止。
	assert.deepEqual(resizeWithin(470, overview, 800, { width: 500, min: 360 }), [440, 360]);
	// 往回拖到 300：另一栏回到开始时的 800，不会更宽。
	assert.deepEqual(resizeWithin(300, overview, 1200, { width: 800, min: 360 }), [300, 800]);
	// 没有另一栏时只受 room 和自己的范围限制；小数四舍五入。
	assert.deepEqual(resizeWithin(2000.4, { min: 360, max: Infinity }, 1500, { width: 0, min: 0 }), [1500, 0]);
	assert.deepEqual(resizeWithin(100, overview, 1500, { width: 0, min: 0 }), [280, 0]);
});
