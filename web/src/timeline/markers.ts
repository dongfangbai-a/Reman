import type { IAttachment, IMember } from '../api/types.ts';
import { attachmentKindOfPath } from '../lib/attachments.ts';
import { shortTime } from '../lib/format.ts';
import { externalHeading, markerSummary, messageHeading, reminderHeading, sentHeading, USER_INPUT_LABEL } from './labels.ts';
import { parseArguments, type Row } from './rows.ts';

/** 刻度颜色：收到的消息、发出的消息、用户输入、定时和外部事件。 */
export type MarkerTone = 'in' | 'out' | 'accent' | 'muted';

/** 时间线右侧定位刻度条上的一个刻度：只给有颜色边的顶层行。 */
export interface ITimelineMarker {
	/** 对应的行 key（行元素上的 data-scroll-id）。 */
	readonly key: string;
	readonly tone: MarkerTone;
	/** 第一行：和时间线标题同一套文案，后面带时间。 */
	readonly label: string;
	/** 第二行：正文第一行的短摘要；没有内容时为空串。 */
	readonly summary: string;
}

/** 刻度间距、上下留白、默认/悬停宽度、刻度条最大高度。 */
export const MARKER_PITCH = 12;
export const MARKER_PADDING = 8;
export const MARKER_WIDTH = 14;
export const MARKER_HOVER_WIDTH = 24;
export const MARKER_MAX_HEIGHT = 520;

/** 从排好的行里挑出有颜色边的顶层行：发送的消息、收到的消息、用户输入、定时、外部事件。 */
export function collectMarkers(rows: readonly Row[], owner: IMember, memberById: ReadonlyMap<string, IMember>, groupById: ReadonlyMap<string, string>): ITimelineMarker[] {
	const markers: ITimelineMarker[] = [];
	for (const row of rows) {
		if (row.kind === 'sent') {
			const args = parseArguments(row.call.output['arguments']);
			const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {};
			const target = typeof record['target'] === 'string' ? record['target'] : '';
			const text = typeof record['text'] === 'string' ? record['text'] : '';
			const attachments = Array.isArray(record['attachments']) ? record['attachments'].map(String) : [];
			const attachmentKinds: IAttachment['kind'][] = attachments.map(attachmentKindOfPath);
			const status = sentStatus(row.result?.result);
			const heading = `${sentHeading(target, { memberName: memberById.get(target)?.name, groupName: groupById.get(target), supplied: record['target_name'] })}${status ? ` ${status}` : ''} · ${shortTime(row.call.createdAt)}`;
			markers.push({ key: row.key, tone: 'out', label: heading, summary: markerSummary(text, attachmentKinds) });
			continue;
		}
		if (row.kind !== 'entry') continue;
		const { entry } = row;
		switch (entry.kind) {
			case 'message': {
				const { message } = entry;
				const groupName = message.conversation.kind === 'group' ? groupById.get(message.conversation.groupId) : undefined;
				const senderName = memberById.get(message.senderMemberId)?.name ?? '未知成员';
				markers.push({
					key: row.key, tone: 'in',
					label: `${messageHeading(message, owner.memberId, owner.name, senderName, groupName)} · ${shortTime(entry.createdAt)}`,
					summary: markerSummary(message.text, message.attachments.map(attachment => attachment.kind)),
				});
				break;
			}
			case 'user_input':
				markers.push({
					key: row.key, tone: 'accent',
					label: `${USER_INPUT_LABEL} · ${shortTime(entry.createdAt)}`,
					summary: markerSummary(entry.input.text, entry.input.attachments.map(attachment => attachment.kind)),
				});
				break;
			case 'reminder':
				markers.push({ key: row.key, tone: 'muted', label: `${reminderHeading(entry.reminder)} · ${shortTime(entry.createdAt)}`, summary: markerSummary(entry.reminder.note) });
				break;
			case 'external_event':
				markers.push({ key: row.key, tone: 'muted', label: `${externalHeading(entry.external.source)} · ${shortTime(entry.createdAt)}`, summary: markerSummary(entry.external.text) });
				break;
		}
	}
	return markers;
}

/** 发出的消息没发成时标题后面带的状态，和时间线 SentMessage 的写法一致。 */
function sentStatus(recorded: { readonly stopped?: string; readonly isError?: boolean } | undefined): string {
	if (!recorded) return '';
	if (recorded.stopped === 'before') return '未发送';
	if (recorded.stopped === 'during') return '已中止';
	if (recorded.isError) return '出错';
	return '';
}

/** 刻度列（所有刻度）的总高度：上下留白 + 每个刻度一个 12px 的槽。 */
export function markerContentHeight(count: number): number {
	return MARKER_PADDING * 2 + count * MARKER_PITCH;
}

/** 第 index 个刻度在刻度列里的中心纵坐标。 */
export function markerY(index: number): number {
	return MARKER_PADDING + index * MARKER_PITCH + MARKER_PITCH / 2;
}

/** 刻度上的梯子：可滚动那一侧靠近边缘的三档宽度（离边缘 0–12、12–24、24–36px），再远恢复默认宽度。 */
export const MARKER_LADDER_WIDTHS = [5, 8, 11] as const;

/** 按刻度在可见区里的纵坐标 y（相对刻度条顶部）、轨道高度和哪一侧还能滚，算梯子宽度；两侧都靠边时取更窄的。 */
export function markerLadderWidth(y: number, trackHeight: number, above: boolean, below: boolean): number {
	let width: number = MARKER_WIDTH;
	if (above && y < MARKER_PITCH * MARKER_LADDER_WIDTHS.length) width = Math.min(width, MARKER_LADDER_WIDTHS[Math.max(0, Math.floor(y / MARKER_PITCH))] ?? MARKER_WIDTH);
	if (below) {
		const fromBottom = trackHeight - y;
		if (fromBottom < MARKER_PITCH * MARKER_LADDER_WIDTHS.length) width = Math.min(width, MARKER_LADDER_WIDTHS[Math.max(0, Math.floor(fromBottom / MARKER_PITCH))] ?? MARKER_WIDTH);
	}
	return width;
}

/**
 * 在可见的刻度里找离 y（相对刻度条可见顶部）最近、且在半径内的那个。
 * stripScrollTop 是刻度列自身的滚动量；滚出可见区的刻度不参与命中。
 */
export function nearestMarker(count: number, stripScrollTop: number, trackHeight: number, y: number, radius: number): number | undefined {
	let best: number | undefined;
	let bestDistance = radius;
	for (let index = 0; index < count; index++) {
		const visibleY = markerY(index) - stripScrollTop;
		if (visibleY < -radius || visibleY > trackHeight + radius) continue;
		const distance = Math.abs(visibleY - y);
		if (distance <= bestDistance) {
			bestDistance = distance;
			best = index;
		}
	}
	return best;
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), Math.max(min, max));
}
