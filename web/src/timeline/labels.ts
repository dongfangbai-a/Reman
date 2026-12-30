import type { IAttachment, IMessage, IReminderFired } from '../api/types.ts';
import { attachmentLabel } from '../lib/attachments.ts';
import { durationText, reminderDateTime } from '../lib/reminder.ts';
import { isRecord } from '../lib/toolCall.ts';

/** 用户在时间线里直接说话的标题：时间线和刻度提示共用。 */
export const USER_INPUT_LABEL = '用户输入';

/** 刻度提示第二行的短摘要：正文空白合并成一行；正文为空时写附件数量，都没有就是空串。 */
export function markerSummary(text: string, attachmentKinds: readonly IAttachment['kind'][] = []): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	if (flat) return flat;
	return attachmentKinds.length > 0 ? attachmentLabel(attachmentKinds) : '';
}

/** 旧调用只有 ID；新调用名称和 ID 不一致时同时展示，不能只显示 ID 指向的人。 */
function recipientLabel(id: string, current?: string, supplied?: unknown): string {
	if (typeof supplied !== 'string' || !supplied.trim() || current === supplied) return current ?? id;
	return current ? `${supplied}（${id} 对应 ${current}）` : `${supplied}（${id}）`;
}

export function mentionLabel(item: unknown, nameOf: (id: string) => string | undefined): string {
	if (item === 'all') return '所有人';
	if (typeof item === 'string') return nameOf(item) ?? item;
	if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') return '无效点名';
	return recipientLabel(item.id, nameOf(item.id), item.name);
}

/** 对话或工具里的对象名字：群聊写「群聊「名字」」，私聊写成员名；没有时照时间线的写法用 ID。 */
export function conversationLabel(id: string, memberName?: string, groupName?: string, supplied?: unknown): string {
	if (id.startsWith('G_')) return `群聊「${recipientLabel(id, groupName, supplied)}」`;
	return recipientLabel(id, memberName, supplied);
}

/** 发出的消息的标题：发送给/发送到 + 名字；还没拿到目标时写「发送消息」。 */
export function sentHeading(target: string, names: { readonly memberName?: string; readonly groupName?: string; readonly supplied?: unknown }): string {
	if (!target) return '发送消息';
	return `${target.startsWith('G_') ? '发送到' : '发送给'} ${conversationLabel(target, names.memberName, names.groupName, names.supplied)}`;
}

/** 收到的消息的来源：私聊 / 群聊「名字」。 */
export function messageSourceLabel(conversation: IMessage['conversation'], groupName?: string): string {
	if (conversation.kind === 'direct') return '私聊';
	return `群聊「${groupName ?? conversation.groupId}」`;
}

/** 收到的消息的标题（不含时间）：来源 · 发送者，带点名和外部事件。 */
export function messageHeading(message: IMessage, ownerId: string, ownerName: string, senderName: string, groupName?: string): string {
	const mentioned = message.mentionAll || message.mentionedMemberIds.includes(ownerId);
	return `${messageSourceLabel(message.conversation, groupName)} · ${senderName}${mentioned ? ` · 点名了 ${ownerName}` : ''}${message.external ? ` · 外部事件 ${message.external.source}` : ''}`;
}

/** 定时的标题（不含时间）：定时 · 原定时间 …，晚了带延迟。 */
export function reminderHeading(reminder: IReminderFired): string {
	const late = durationText(reminder.lateMs);
	return `定时 · 原定时间 ${reminderDateTime(reminder.time)}${late ? ` · 延迟 ${late}` : ''}`;
}

/** 外部事件的标题（不含时间）。 */
export function externalHeading(source: string): string {
	return `外部事件 · ${source}`;
}
