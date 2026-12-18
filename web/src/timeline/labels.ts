import type { IAttachment, IMessage, IReminderFired } from '../api/types.ts';
import { attachmentLabel } from '../lib/attachments.ts';
import { durationText, reminderDateTime } from '../lib/reminder.ts';

/** 用户在时间线里直接说话的标题：时间线和刻度提示共用。 */
export const USER_INPUT_LABEL = '用户输入';

/** 刻度提示第二行的短摘要：正文空白合并成一行；正文为空时写附件数量，都没有就是空串。 */
export function markerSummary(text: string, attachmentKinds: readonly IAttachment['kind'][] = []): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	if (flat) return flat;
	return attachmentKinds.length > 0 ? attachmentLabel(attachmentKinds) : '';
}

/** 对话或工具里的对象名字：群聊写「群聊「名字」」，私聊写成员名；没有时照时间线的写法用 ID。 */
export function conversationLabel(id: string, memberName?: string, groupName?: string): string {
	if (id.startsWith('G_')) return `群聊「${groupName ?? id}」`;
	return memberName ?? id;
}

/** 发出的消息的标题：发送给/发送到 + 名字；还没拿到目标时写「发送消息」。 */
export function sentHeading(target: string, names: { readonly memberName?: string; readonly groupName?: string }): string {
	if (!target) return '发送消息';
	return `${target.startsWith('G_') ? '发送到' : '发送给'} ${conversationLabel(target, names.memberName, names.groupName)}`;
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
