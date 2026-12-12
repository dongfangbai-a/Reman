import { ALL_MEMBERS_NAME } from '../common/names.ts';
import { promptText } from '../prompts/index.ts';
import { describeLocal, formatDuration, parseDateTime } from '../common/time.ts';
import type { Groups } from '../groups/groups.ts';
import type { Members } from '../members/members.ts';
import { formatSize, type IAttachment } from '../messages/attachments.ts';
import type { IMessage } from '../messages/messages.ts';
import type { IReminderFired } from '../reminders/reminders.ts';
import type { IExternalEventItem, IGroupEvent, ITaskResult, ITerminalEvent, IUserInput } from '../timeline/timeline.ts';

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

	/** 收到的消息：开头一行说明来源，下面是正文（代发的外部事件先列出 meta），最后每个附件一行。 */
	receivedMessage(viewerMemberId: string, message: IMessage): string {
		return this.withAttachments(this.receivedHead(viewerMemberId, message), messageBody(message), message.attachments).text;
	}

	/** 收到的消息放进上下文的内容：和 receivedMessage 的文字一样，另外带上图片。 */
	receivedMessageParts(viewerMemberId: string, message: IMessage): MessagePart[] {
		return this.withAttachments(this.receivedHead(viewerMemberId, message), messageBody(message), message.attachments).parts;
	}

	/** 路由投给成员的外部事件：第一行写来源，接着每个 meta 一行，空一行后是正文。 */
	externalEvent(event: IExternalEventItem): string {
		return promptText().describe.externalSource(event.source, externalBody(event.meta, event.text));
	}

	/** 用户在时间线里直接说的话：正文和附件；来源行在拼上下文时加。 */
	userInput(input: IUserInput): string {
		return this.withAttachments(undefined, input.text, input.attachments).text;
	}

	/** 用户直接说的话放进上下文的内容：和 userInput 的文字一样，另外带上图片。 */
	userInputParts(input: IUserInput): MessagePart[] {
		return this.withAttachments(undefined, input.text, input.attachments).parts;
	}

	/** 自己发出的消息。 */
	sentMessage(viewerMemberId: string, message: IMessage): string {
		let head: string;
		if (message.conversation.kind === 'direct') {
			const peer = message.conversation.memberIds.find(memberId => memberId !== viewerMemberId)!;
			head = promptText().describe.sentDirect(this.member(peer));
		} else {
			const mentions = this.mentions(viewerMemberId, message);
			head = promptText().describe.sentGroup(this.group(message.conversation.groupId), mentions);
		}
		return this.withAttachments(head, message.text, message.attachments).text;
	}

	message(viewerMemberId: string, message: IMessage): string {
		return message.senderMemberId === viewerMemberId ? this.sentMessage(viewerMemberId, message) : this.receivedMessage(viewerMemberId, message);
	}

	groupEvent(event: IGroupEvent): string {
		const actor = event.actorMemberId === null ? promptText().describe.actorUser : this.member(event.actorMemberId);
		const group = promptText().describe.groupLabel(event.groupName, event.groupId);
		const t = promptText().describeEvents;
		switch (event.type) {
			case 'added': return t.groupAdded(actor, group);
			case 'removed': return t.groupRemoved(actor, group);
			case 'dissolved': return t.groupDissolved(actor, group);
			case 'restored': return t.groupRestored(group);
			// 写明以后会怎样，和通讯录开头对关注的说明一致。
			case 'watched': return t.groupWatched(actor, group);
			case 'unwatched': return t.groupUnwatched(actor, group);
		}
	}

	taskResult(task: ITaskResult): string {
		const t = promptText().describeEvents;
		const head = t.taskHead(task.taskId, task.toolName);
		// 还在跑的任务写在第一行、不接在输出后面：接在后面会被当成这个任务的输出。全部列出，不截断。
		const remaining = task.remainingTasks?.length
			? t.taskRemaining(task.remainingTasks.length, task.remainingTasks.map(other => t.taskItem(other.taskId, other.toolName)).join(promptText().directory.listSeparator))
			// 成员被删除时没法再起任务，这句对它没意义；其余没别的任务时说明此后无法再唤醒。
			: task.wokeFromIdle && !task.cancelledOnDelete ? t.taskLast() : '';
		switch (task.status) {
			case 'completed': return t.taskCompleted(head, remaining, task.output);
			case 'failed': return t.taskFailed(head, remaining, task.output);
			case 'cancelled':
			case 'interrupted': {
				const how = task.status === 'interrupted' ? t.stoppedInterrupted : task.cancelledOnDelete ? t.stoppedDeleted : task.cancelledByMember ? t.stoppedByYou : t.stoppedByUser;
				const before = task.status === 'interrupted' ? t.beforeInterrupted : t.beforeCancelled;
				if (task.stoppedOutput === 'kept') return t.taskStoppedKept(head, how, remaining, before, task.output);
				if (task.stoppedOutput === 'lost') return t.taskStoppedLost(head, how, remaining);
				return t.taskStoppedNone(head, how, remaining, before);
			}
		}
	}

	/** 定时到了：标明是系统提示，写明原定时间、以后还来不来，然后是成员自己记下的事。 */
	reminder(fired: IReminderFired): string {
		const local = parseDateTime(fired.time);
		const late = formatDuration(fired.lateMs);
		const t = promptText().describeEvents;
		return [
			t.reminderFired(fired.reminderId),
			t.reminderTime(local ? describeLocal(local, local.year) : fired.time, fired.timeZone, late ?? ''),
			fired.repeat ? t.reminderRepeat(fired.repeat, fired.next ?? '') : t.reminderOnce,
			t.reminderNote,
			fired.note,
		].join('\n');
	}

	terminalEvent(event: ITerminalEvent): string {
		switch (event.event) {
			case 'released':
				if (event.request !== null) return promptText().describeEvents.terminalReleasedWithRequest(event.terminalId, event.request);
				if (event.waiting) return promptText().describeEvents.terminalReleasedAfterWaiting(event.terminalId);
				return promptText().describeEvents.terminalReturned(event.terminalId);
			case 'declined':
				return promptText().describeEvents.terminalDeclined(event.terminalId, event.request ?? undefined);
			case 'closed':
			case 'exited': {
				// 成员还在等用户交还，终端却没了：写明它在等什么、现在怎样了。
				const t = promptText().describeEvents;
				const before = event.request !== null ? t.terminalBeforeRequest(event.terminalId, event.request) : t.terminalBeforeWaiting(event.terminalId);
				if (event.event === 'exited') return t.terminalExited(before, String(event.exitCode));
				return event.closedBy === 'user' ? t.terminalClosedByUser(before) : t.terminalClosedByMember(before, this.member(event.closedBy!));
			}
		}
	}

	/**
	 * 收到的消息的说明行：只写每条不一样、要用到的，即哪个私聊或群聊、谁发的、点名了谁，和回复要用的 ID。
	 * 如「群聊「讨论组」(G_…) 张三(M_…) 点名了你」「张三(M_…) 私聊你」。
	 */
	private receivedHead(viewerMemberId: string, message: IMessage): string {
		const sender = this.member(message.senderMemberId);
		const forwarded = message.external ? promptText().describe.forwarded(message.external.source) : undefined;
		if (message.conversation.kind === 'direct') return promptText().describe.receivedDirect(sender, forwarded);
		const mentions = this.mentions(viewerMemberId, message);
		return promptText().describe.receivedGroup(this.group(message.conversation.groupId), sender, forwarded, mentions);
	}

	/**
	 * 说明行、正文，然后每个附件一行写文件名、大小和本地路径；图片放在它那一行后面。
	 * 没有说明行时（用户直接说的话）从正文开始，没有正文时直接是附件。
	 */
	private withAttachments(head: string | undefined, text: string, attachments: readonly IAttachment[]): { text: string; parts: MessagePart[] } {
		const lines = head === undefined ? (text ? [text] : []) : [text ? `${head}：\n${text}` : `${head}：`];
		if (attachments.length > 0 && lines.length > 0) lines.push('');
		const parts: MessagePart[] = [];
		let pending = [...lines];
		attachments.forEach((attachment, index) => {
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

	member(memberId: string): string {
		return promptText().describe.memberLabel(this.members.name(memberId) ?? promptText().describe.unknownMember, memberId);
	}

	private group(groupId: string): string {
		return promptText().describe.groupLabel(this.groups.name(groupId) ?? groupId, groupId);
	}

	/** 点名了谁：自己写「你」，排在最前面；点名了所有人写「所有人」；没有点名时是空的。 */
	private mentions(viewerMemberId: string, message: IMessage): string {
		if (message.mentionAll) return promptText().describe.mentionAll;
		const others = message.mentionedMemberIds.filter(memberId => memberId !== viewerMemberId).map(memberId => this.member(memberId));
		const names = message.mentionedMemberIds.includes(viewerMemberId) ? [promptText().describe.mentionYou, ...others] : others;
		return names.join(promptText().describe.mentionSeparator);
	}
}

/** 消息的正文；真人成员代发的外部事件先列出 meta。 */
function messageBody(message: IMessage): string {
	return message.external ? externalBody(message.external.meta, message.text) : message.text;
}

/** 附件那一行：文件名、是不是图片、大小和本地路径。index 从 0 算。 */
function attachmentLine(attachment: IAttachment, index: number): string {
	if (!attachment.path) return promptText().describe.attachmentMissing(index + 1, attachment.name);
	return promptText().describe.attachmentLine(index + 1, attachment.name, attachment.kind === 'image', formatSize(attachment.size), attachment.path);
}

/** 查历史匹配用的正文：正文后面每个附件一行，和给模型看的写法一样，不含来源说明。按文件名、「图片」也能找到。 */
export function searchText(text: string, attachments: readonly IAttachment[]): string {
	return [text, ...attachments.map(attachmentLine)].filter(Boolean).join('\n');
}

/** 外部事件的内容：每个 meta 一行，空一行后是正文。 */
export function externalBody(meta: Readonly<Record<string, string>>, text: string): string {
	const lines = Object.entries(meta).map(([key, value]) => `${key}: ${value}`);
	return lines.length > 0 ? `${lines.join('\n')}\n\n${text}` : text;
}
