import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IMember } from '../api/types.ts';
import { collectMarkers, MARKER_HOVER_WIDTH, MARKER_LADDER_WIDTHS, MARKER_WIDTH, markerContentHeight, markerLadderWidth, markerY, nearestMarker } from './markers.ts';
import type { Row } from './rows.ts';
import { mentionLabel, sentHeading } from './labels.ts';

const owner = { memberId: 'M_OWNER', name: '沈安' } as IMember;
const members = new Map<string, IMember>([
	['M_OWNER', owner],
	['M_PEER', { memberId: 'M_PEER', name: '安澜' } as IMember],
]);
const groups = new Map([['G_ONE', '研发群']]);

function entryRow(key: string, entry: object): Row {
	return { kind: 'entry', key, entry } as unknown as Row;
}

function sentRow(key: string, target: string | undefined, createdAt = 1000, extra: { text?: string; attachments?: string[]; result?: object } = {}): Row {
	return {
		kind: 'sent',
		key,
		call: { createdAt, output: { type: 'function_call', name: 'send_message', call_id: 'c1', arguments: JSON.stringify({ ...(target === undefined ? {} : { target }), text: extra.text ?? 'hi', ...(extra.attachments ? { attachments: extra.attachments } : {}) }) } },
		result: extra.result,
	} as unknown as Row;
}

test('发送记录兼容旧点名 ID 和新名称配对；错配时显示两者，不把对象转成字符串', () => {
	const nameOf = (id: string) => members.get(id)?.name;
	assert.equal(mentionLabel('all', nameOf), '所有人');
	assert.equal(mentionLabel('M_PEER', nameOf), '安澜');
	assert.equal(mentionLabel({ name: '安澜', id: 'M_PEER' }, nameOf), '安澜');
	assert.equal(mentionLabel({ name: '其他', id: 'M_PEER' }, nameOf), '其他（M_PEER 对应 安澜）');
	assert.equal(mentionLabel({ name: '原名', id: 'M_GONE' }, nameOf), '原名（M_GONE）');
	assert.equal(mentionLabel({ name: '安澜' }, nameOf), '无效点名');
	assert.equal(sentHeading('G_ONE', { groupName: '研发群', supplied: '其他群' }), '发送到 群聊「其他群（G_ONE 对应 研发群）」');
	assert.equal(sentHeading('M_PEER', { memberName: '安澜', supplied: '安澜' }), '发送给 安澜');
});

test('定位刻度：只挑有颜色边的顶层行，颜色、tip 文案和摘要对得上', () => {
	const rows: Row[] = [
		{ kind: 'run', key: 'run:1', run: {} } as unknown as Row,
		entryRow('item:1', { kind: 'message', itemId: 1, createdAt: 1000, message: { conversation: { kind: 'direct', memberId: 'M_OWNER' }, senderMemberId: 'M_PEER', text: '你好\n第二行', attachments: [], mentionAll: false, mentionedMemberIds: [] } }),
		entryRow('item:2', { kind: 'user_input', itemId: 2, createdAt: 2000, input: { text: '在吗', attachments: [] } }),
		{ kind: 'process', key: 'process:3', steps: [] } as unknown as Row,
		entryRow('item:4', { kind: 'reminder', itemId: 4, createdAt: 3000, reminder: { note: '起床', time: '2026-12-18 08:00', lateMs: 0 } }),
		entryRow('item:5', { kind: 'external_event', itemId: 5, createdAt: 4000, external: { source: 'github', text: 'pr', meta: {} } }),
		sentRow('item:6', 'M_PEER', 5000),
		sentRow('item:7', 'G_ONE', 6000),
		sentRow('item:8', undefined, 7000),
		{ kind: 'output', key: 'item:9', entry: {} } as unknown as Row,
		entryRow('item:10', { kind: 'group_event', itemId: 10, createdAt: 8000, event: {} }),
	];

	const markers = collectMarkers(rows, owner, members, groups);
	assert.deepEqual(markers.map(marker => [marker.key, marker.tone]), [
		['item:1', 'in'],
		['item:2', 'accent'],
		['item:4', 'muted'],
		['item:5', 'muted'],
		['item:6', 'out'],
		['item:7', 'out'],
		['item:8', 'out'],
	]);
	assert.match(markers[0]!.label, /^私聊 · 安澜 · /);
	assert.equal(markers[0]!.summary, '你好 第二行');
	assert.match(markers[1]!.label, /^用户输入 · /);
	assert.equal(markers[1]!.summary, '在吗');
	assert.match(markers[2]!.label, /^定时 · 原定时间 /);
	assert.equal(markers[2]!.summary, '起床');
	assert.match(markers[3]!.label, /^外部事件 · github · /);
	assert.equal(markers[3]!.summary, 'pr');
	assert.match(markers[4]!.label, /^发送给 安澜 · /);
	assert.equal(markers[4]!.summary, 'hi');
	assert.match(markers[5]!.label, /^发送到 群聊「研发群」 · /);
	assert.match(markers[6]!.label, /^发送消息 · /);
	// 找不到名字时照时间线的写法用 ID。
	assert.match(collectMarkers([sentRow('item:1', 'M_NOPE')], owner, members, groups)[0]!.label, /^发送给 M_NOPE · /);
	assert.match(collectMarkers([sentRow('item:1', 'G_NOPE')], owner, members, groups)[0]!.label, /^发送到 群聊「G_NOPE」 · /);
});

test('定位刻度：收到的群聊消息带点名、附件摘要；发出的失败消息带状态', () => {
	const groupMessage = entryRow('item:1', {
		kind: 'message', itemId: 1, createdAt: 1000,
		message: {
			conversation: { kind: 'group', groupId: 'G_ONE' }, senderMemberId: 'M_PEER', text: '', mentionAll: true, mentionedMemberIds: [],
			attachments: [{ kind: 'image', name: 'a.png' }, { kind: 'file', name: 'b.txt' }],
		},
	});
	const failed = sentRow('item:2', 'M_PEER', 2000, { text: '', attachments: ['/tmp/a.PNG', '/tmp/b.txt'], result: { result: { name: 'send_message', callId: 'c1', output: '', isError: false, stopped: 'before' } } });
	const markers = collectMarkers([groupMessage, failed], owner, members, groups);
	assert.match(markers[0]!.label, /^群聊「研发群」 · 安澜 · 点名了 沈安 · /);
	assert.equal(markers[0]!.summary, '1 张图片 · 1 个文件');
	assert.match(markers[1]!.label, /^发送给 安澜 未发送 · /);
	assert.equal(markers[1]!.summary, '1 张图片 · 1 个文件');
});

test('定位刻度：等距排布，高度随刻度数走并封顶 520', () => {
	assert.equal(markerY(0), 14);
	assert.equal(markerY(1), 26);
	assert.equal(markerY(2), 38);
	assert.equal(markerContentHeight(1), 28);
	assert.equal(markerContentHeight(2), 40);
	assert.equal(markerContentHeight(42), 520);
});

test('定位刻度：默认宽度和悬停宽度，悬停更宽', () => {
	assert.equal(MARKER_WIDTH, 14);
	assert.equal(MARKER_HOVER_WIDTH, 24);
	assert.ok(MARKER_HOVER_WIDTH > MARKER_WIDTH);
});

test('定位刻度：梯子只在可滚动那一侧渐窄，三档 5/8/11 后恢复 14，两侧都靠边取更窄', () => {
	assert.deepEqual([...MARKER_LADDER_WIDTHS], [5, 8, 11]);
	// 只在上面还有刻度：顶部三档 5/8/11，从 36px 起恢复 14；负坐标也算最窄一档。
	assert.equal(markerLadderWidth(-5, 520, true, false), 5);
	assert.equal(markerLadderWidth(6, 520, true, false), 5);
	assert.equal(markerLadderWidth(12, 520, true, false), 8);
	assert.equal(markerLadderWidth(24, 520, true, false), 11);
	assert.equal(markerLadderWidth(36, 520, true, false), 14);
	// 只在下面还有刻度：按离底部的距离对称。
	assert.equal(markerLadderWidth(519, 520, false, true), 5);
	assert.equal(markerLadderWidth(508, 520, false, true), 8);
	assert.equal(markerLadderWidth(496, 520, false, true), 11);
	assert.equal(markerLadderWidth(484, 520, false, true), 14);
	// 两侧都不能滚：全部默认宽；都能滚且靠边重叠时取更窄的。
	assert.equal(markerLadderWidth(6, 520, false, false), 14);
	assert.equal(markerLadderWidth(6, 40, true, true), 5);
	assert.equal(markerLadderWidth(34, 40, true, true), 5);
	assert.equal(markerLadderWidth(20, 40, true, true), 8);
});

test('定位刻度：只在可见刻度里找最近且半径内的', () => {
	// 刻度在列里的中心：14、26、38；滚 20 后可见纵坐标：-6、6、18。
	assert.equal(nearestMarker(3, 20, 100, 7, 12), 1);
	assert.equal(nearestMarker(3, 20, 100, 17, 12), 2);
	assert.equal(nearestMarker(3, 20, 100, 60, 12), undefined);
	// 滚出可见区的不参与命中：滚 40 后第一个刻度在 -26（离指针 -22 只差 4）但它在 -20 以外，选 26 号的 -14。
	assert.equal(nearestMarker(3, 40, 100, -22, 20), 1);
	// 底部同理：轨道 20 高，最后一个刻度在 38，超过 20+12，不参与命中。
	assert.equal(nearestMarker(3, 0, 20, 34, 12), 1);
	assert.equal(nearestMarker(0, 0, 100, 10, 12), undefined);
});
