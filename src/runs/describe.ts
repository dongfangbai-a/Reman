import { formatLocal, formatDuration, localTime } from '../common/time.ts';
import { UNATTENDED_TAKEOVER } from '../common/unattended.ts';
import type { Groups } from '../groups/groups.ts';
import type { Members } from '../members/members.ts';
import { formatSize, type IAttachment } from '../messages/attachments.ts';
import type { IMessage } from '../messages/messages.ts';
import { reminderSchedule, type IReminderFired } from '../reminders/reminders.ts';
import type { IExternalEventItem, IGroupEvent, ITaskResult, ITerminalEvent, IUserInput } from '../timeline/timeline.ts';

export const USER_INPUT_SOURCE = 'User input:';
const forwarded = (source: string) => `Forwarded from external source "${source}"`;

const formatDirectMessage = (sender: string, recipient: string, source?: string) => [
	'Direct message', `From ${sender}`, `To ${recipient}`, source ? forwarded(source) : '',
].filter(Boolean).join(' | ') + ':';

/** 收到的消息在上下文里的内容：文字，图片附件紧跟在说明它的那一行后面。 */
export type MessagePart = { readonly type: 'text'; readonly text: string } | { readonly type: 'image'; readonly resourceId: string };

/** 把消息和群聊变动写成给模型看的文字。上下文和查历史用同一套说法。 */
export class Describer {
	private readonly members: Members;
	private readonly groups: Groups;

	constructor(members: Members, groups: Groups) {
		this.members = members;
		this.groups = groups;
	}

	/** 上下文和查历史共用消息来源行。代发的外部事件先列出 meta，最后每个附件一行。 */
	message(viewerMemberId: string, message: IMessage): string {
		return this.withAttachments(this.messageHead(viewerMemberId, message), messageBody(message), message.attachments).text;
	}

	/** 和 message 的文字一样，另外带上图片。 */
	messageParts(viewerMemberId: string, message: IMessage): MessagePart[] {
		return this.withAttachments(this.messageHead(viewerMemberId, message), messageBody(message), message.attachments).parts;
	}

	/** 路由投给成员的外部事件：第一行写来源，接着每个 meta 一行，空一行后是正文。 */
	externalEvent(event: IExternalEventItem): string {
		return `External source "${event.source}":\n${externalBody(event.meta, event.text)}`;
	}

	/** 用户在时间线里直接说的话：正文和附件；来源行在拼上下文时加。 */
	userInput(input: IUserInput): string {
		return this.withAttachments(undefined, input.text, input.attachments).text;
	}

	/** 用户直接说的话放进上下文的内容：和 userInput 的文字一样，另外带上图片。 */
	userInputParts(input: IUserInput): MessagePart[] {
		return this.withAttachments(undefined, input.text, input.attachments).parts;
	}

	groupEvent(viewerMemberId: string, event: IGroupEvent): string {
		const actor = event.actorMemberId === null ? 'The user' : this.member(event.actorMemberId);
		const group = `"${event.groupName}" (${event.groupId})`;
		const viewer = this.member(viewerMemberId, viewerMemberId);
		switch (event.type) {
			case 'added': return `Group event | ${group} | Added\n${actor} added ${viewer} to the group.`;
			case 'removed': return `Group event | ${group} | Removed\n${actor} removed ${viewer} from the group.`;
			case 'dissolved': return `Group event | ${group} | Dissolved\nGroup creator ${actor} dissolved the group.`;
			case 'restored': return `Group event | ${group} | Restored\nThe group has been restored.`;
			// 写明以后会怎样，和通讯录开头对关注的说明一致。
			case 'watched': return `Group event | ${group} | Follow enabled\n${actor} enabled following for ${viewer}.\nEvery new message in this group will wake you.`;
			case 'unwatched': return `Group event | ${group} | Follow disabled\n${actor} disabled following for ${viewer}.\nOnly messages that mention you will wake you. Other messages will be available the next time you are woken.`;
		}
	}

	/** 任务的交付状态与命令退出码分开。剩余任务必须列全，并在原始输出前给出。 */
	taskResult(task: ITaskResult): string {
		const status = { completed: 'Finished', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted' };
		const lines = [`Background task | ${task.taskId} | Tool ${task.toolName} | ${status[task.status]}`];
		if (task.status === 'interrupted') lines.push('The runtime exited while this task was running.');
		if (task.status === 'cancelled') {
			lines.push(task.cancelledOnDelete ? 'Cancelled because your member account was deleted.'
				: task.cancelledByMember ? 'Cancelled by you.' : 'Cancelled by the user.');
		}
		if (task.remainingTasks?.length) {
			lines.push(`Other running background tasks (${task.remainingTasks.length}):`);
			for (const other of task.remainingTasks) lines.push(`- ${other.taskId} (${other.toolName})`);
		} else if (task.wokeFromIdle && !task.cancelledOnDelete) {
			lines.push('No background tasks remain to wake you again.');
		}
		if (lines.length > 1) lines.push('');
		if (task.status === 'completed' || task.status === 'failed') {
			lines.push(task.status === 'completed' ? 'Output:' : 'Error:', task.output);
		} else {
			const before = task.status === 'interrupted' ? 'before interruption' : 'before cancellation';
			if (task.stoppedOutput === 'kept') lines.push(`Output ${before}:`, task.output);
			else if (task.stoppedOutput === 'lost') lines.push('Output was not saved.');
			else lines.push(`No output ${before}.`);
		}
		return lines.join('\n');
	}

	reminder(fired: IReminderFired): string {
		const late = formatDuration(fired.lateMs);
		const lines = [`Reminder | ${fired.reminderId} | Due`, `Scheduled time: ${fired.time} (${fired.timeZone})`];
		if (late) lines.push(`Delay: ${late}`);
		if (fired.repeat) {
			// 旧记录只有界面用的描述，缺少结构化的周期和下一次的年份，沿用当时的原文。
			const schedule = fired.schedule;
			lines.push(`Schedule: ${schedule ? reminderSchedule(schedule) : fired.repeat}`);
			const next = schedule ? formatLocal(localTime(schedule.nextAt, fired.timeZone)) : fired.next;
			if (next) lines.push(`Next reminder: ${next}`);
		} else lines.push('Schedule: One-time, finished');
		return [...lines, '', 'Your reminder note:', fired.note].join('\n');
	}

	terminalEvent(event: ITerminalEvent): string {
		const status = { released: 'Handed back', declined: 'Takeover declined', exited: 'Program exited', closed: 'Closed' };
		const lines = [`Terminal event | ${event.terminalId} | ${status[event.event]}`];
		switch (event.event) {
			case 'released':
				if (event.request !== null) lines.push('The user has handed the terminal back to you. You can continue.');
				else if (event.waiting) lines.push('You were waiting for the user to finish using this terminal.', 'You can now continue.');
				else lines.push('The user has finished using this terminal and handed it back to you.');
				break;
			case 'declined':
				lines.push(event.unattended ? UNATTENDED_TAKEOVER : 'The user declined your takeover request. You can continue.');
				break;
			case 'exited':
				lines.push(`Exit code: ${event.exitCode}`, 'The program exited while you were waiting for the user.');
				break;
			case 'closed': {
				const actor = event.closedBy === 'user' ? 'The user' : this.member(event.closedBy!);
				lines.push(`${actor} closed this terminal while you were waiting.`);
				break;
			}
		}
		if (event.request !== null) lines.push('Your previous request:', event.request);
		return lines.join('\n');
	}

	/** 收发共用格式，只在自己的姓名和 ID 后做标记，点名名单沿用消息中的顺序。 */
	private messageHead(viewerMemberId: string, message: IMessage): string {
		const { conversation, senderMemberId, external } = message;
		const label = (id: string) => this.member(id, viewerMemberId);
		if (conversation.kind === 'direct') {
			const recipient = conversation.memberIds.find(id => id !== senderMemberId)!;
			return formatDirectMessage(label(senderMemberId), label(recipient), external?.source);
		}
		const group = `Group chat "${this.groups.name(conversation.groupId) ?? conversation.groupId}" (${conversation.groupId})`;
		const head = [group, `From ${label(senderMemberId)}`];
		if (message.mentionAll) head.push('Mentions everyone');
		else if (message.mentionedMemberIds.length) head.push(`Mentions ${message.mentionedMemberIds.map(label).join(', ')}`);
		if (external) head.push(forwarded(external.source));
		return head.join(' | ') + ':';
	}

	/**
	 * 说明行、正文，然后每个附件写文件名、大小和本地路径；图片放在它那一行后面。
	 * 没有说明行时（用户直接说的话）从正文开始，没有正文时直接是附件。
	 */
	private withAttachments(head: string | undefined, text: string, attachments: readonly IAttachment[]): { text: string; parts: MessagePart[] } {
		const lines = [head, text].filter((line): line is string => !!line);
		if (attachments.length > 0 && lines.length > 0) lines.push('');
		const parts: MessagePart[] = [];
		let pending = [...lines];
		attachments.forEach((attachment, index) => {
			if (index > 0) {
				lines.push('');
				if (pending.length) pending.push('');
			}
			const line = attachmentLine(attachment, index);
			lines.push(line);
			pending.push(line);
			if (attachment.kind === 'image') {
				parts.push({ type: 'text', text: pending.join('\n') }, { type: 'image', resourceId: attachment.resourceId });
				pending = [];
			}
		});
		if (pending.length > 0) parts.push({ type: 'text', text: pending.join('\n') });
		return { text: lines.join('\n'), parts };
	}

	member(memberId: string, viewerMemberId?: string): string {
		const label = `${this.members.name(memberId) ?? 'unknown member'} (${memberId})`;
		return memberId === viewerMemberId ? `${label} [you]` : label;
	}
}

/** 消息的正文；真人成员代发的外部事件先列出 meta。 */
function messageBody(message: IMessage): string {
	return message.external ? externalBody(message.external.meta, message.text) : message.text;
}

/** 附件说明：文件名、是不是图片、大小和本地路径。index 从 0 算。 */
function attachmentLine(attachment: IAttachment, index: number): string {
	if (!attachment.path) return `Attachment ${index + 1} | ${attachment.name} | Content unavailable`;
	return `Attachment ${index + 1} | ${attachment.kind === 'image' ? 'Image' : 'File'} | ${attachment.name} | ${formatSize(attachment.size)}\nPath: ${attachment.path}`;
}

/** 查历史匹配用的正文：正文后面每个附件的说明和给模型看的写法一样，不含来源说明。按文件名或 Image 也能找到。 */
export function searchText(text: string, attachments: readonly IAttachment[]): string {
	return [text, ...attachments.map(attachmentLine)].filter(Boolean).join('\n');
}

/** 外部事件的内容：每个 meta 一行，空一行后是正文。 */
export function externalBody(meta: Readonly<Record<string, string>>, text: string): string {
	const lines = Object.entries(meta).map(([key, value]) => `${key}: ${value}`);
	return lines.length > 0 ? `${lines.join('\n')}\n\n${text}` : text;
}
