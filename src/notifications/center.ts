import type { DeltaEvent, EventHub, RuntimeEvent } from '../common/events.ts';
import { errorMessage } from '../common/errors.ts';
import { isRecord } from '../common/json.ts';
import type { Groups } from '../groups/groups.ts';
import type { Members, IMember } from '../members/members.ts';
import type { Messages, IMessage } from '../messages/messages.ts';
import type { Runs } from '../runs/runs.ts';
import type { Approvals, IApproval } from '../tools/approvals.ts';
import type { Tools } from '../tools/tools.ts';
import type { Terminals } from '../terminals/terminals.ts';
import type { ConversationRef } from '../common/events.ts';
import { NotificationSettingsStore, type INotificationSettingsSnapshot } from './settings.ts';

/** 桌面壳弹出的原生通知。运行时生成成品文案和目标路径，桌面壳只负责显示、过滤和切换。 */
export interface IDesktopNotification {
	readonly id: number;
	readonly kind: 'approval' | 'takeover' | 'message' | 'failure';
	readonly title: string;
	readonly body: string;
	/** 同一实例内用来替换同类通知的标识（不同实例由桌面壳再区分）。 */
	readonly tag: string;
	/** 点击后打开的站内路径；没有时回到该实例上次的页面。 */
	readonly path?: string;
	/** 点击后打开概况栏（审批通知用）。 */
	readonly openOverview?: boolean;
	/** 点击后打开工作台里的这个终端（接管终端通知用）。 */
	readonly openTerminalId?: string;
}

interface INotificationCenterOptions {
	readonly settingsPath?: string;
	readonly events: EventHub;
	readonly members: Members;
	readonly approvals: Approvals;
	readonly terminals: Terminals;
	readonly messages: Messages;
	readonly groups: Groups;
	readonly runs: Runs;
	readonly tools: Tools;
}

type InboxEntry =
	| { readonly kind: 'approval'; readonly key: string; readonly memberId: string; readonly at: number; readonly approval: IApproval }
	| { readonly kind: 'takeover'; readonly key: string; readonly memberId: string; readonly at: number; readonly terminalId: string; readonly request: string };

const RECENT_LIMIT = 64;

/**
 * 运行时的通知中心：跟着运行时事件和设置生成通知，推给订阅者（桌面壳的 SSE 连接）。
 * 规则和网页端现有通知一致：第一次看到的待处理/出错状态不补发，设置关着时也继续记基线；消息通知按提醒真人和点名规则过滤。
 */
export class NotificationCenter {
	private readonly store: NotificationSettingsStore;
	private readonly events: EventHub;
	private readonly members: Members;
	private readonly approvals: Approvals;
	private readonly terminals: Terminals;
	private readonly messages: Messages;
	private readonly groups: Groups;
	private readonly runs: Runs;
	private readonly tools: Tools;
	private readonly subscribers = new Set<(notification: IDesktopNotification) => void>();
	private readonly recent: IDesktopNotification[] = [];
	private seenInbox: Set<string>;
	private failedMembers: Set<string>;
	private nextId = 1;

	constructor(options: INotificationCenterOptions) {
		this.store = new NotificationSettingsStore(options.settingsPath);
		this.events = options.events;
		this.members = options.members;
		this.approvals = options.approvals;
		this.terminals = options.terminals;
		this.messages = options.messages;
		this.groups = options.groups;
		this.runs = options.runs;
		this.tools = options.tools;
		// 先记下现在已经在等的和已经出错的，第一次变化之前的不补发。
		this.seenInbox = new Set(this.inboxEntries().map(entry => entry.key));
		this.failedMembers = this.failedMembersNow();
		this.events.subscribe(({ event }) => {
			try {
				this.handleEvent(event);
			} catch (error) {
				console.warn(`生成通知失败：${errorMessage(error)}`);
			}
		});
	}

	settingsSnapshot(): INotificationSettingsSnapshot {
		return this.store.snapshot();
	}

	updateSettings(input: unknown): INotificationSettingsSnapshot {
		return this.store.update(input);
	}

	/** 订阅新通知；返回取消订阅的函数。 */
	subscribe(listener: (notification: IDesktopNotification) => void): () => void {
		this.subscribers.add(listener);
		return () => this.subscribers.delete(listener);
	}

	/** id 大于 after 的最近通知（断线重连补发用）。 */
	since(after: number): readonly IDesktopNotification[] {
		return this.recent.filter(notification => notification.id > after);
	}

	private handleEvent(event: RuntimeEvent | DeltaEvent): void {
		switch (event.type) {
			case 'approval.changed':
			case 'terminal.changed':
				this.checkInbox();
				break;
			case 'message.created':
				this.checkMessage(event.messageId, event.memberIds);
				break;
			case 'run.changed':
			case 'member.changed':
			case 'work.changed':
				this.checkFailures();
				break;
			default:
				break;
		}
	}

	private inboxEntries(): InboxEntry[] {
		const entries: InboxEntry[] = [];
		for (const approval of this.approvals.list({ pendingOnly: true })) {
			entries.push({ kind: 'approval', key: `approval-${approval.approvalId}`, memberId: approval.memberId, at: approval.createdAt, approval });
		}
		for (const terminal of this.terminals.list()) {
			if (terminal.status !== 'running') continue;
			for (const request of terminal.takeoverRequests) {
				entries.push({
					kind: 'takeover', key: `takeover-${terminal.terminalId}-${request.memberId}`, memberId: request.memberId,
					at: request.requestedAt, terminalId: terminal.terminalId, request: request.request,
				});
			}
		}
		entries.sort((left, right) => left.at - right.at);
		return entries;
	}

	private checkInbox(): void {
		const entries = this.inboxEntries();
		const fresh = entries.filter(entry => !this.seenInbox.has(entry.key));
		this.seenInbox = new Set(entries.map(entry => entry.key));
		if (!this.store.snapshot().settings.inboxNotifications) return;
		for (const entry of fresh) {
			const name = this.members.get(entry.memberId)?.name ?? '成员';
			if (entry.kind === 'approval') {
				const subject = approvalSubject(entry.approval.toolName, entry.approval.arguments);
				const label = toolLabel(this.tools, entry.approval.toolName);
				this.publish({
					kind: 'approval',
					title: `${name} 等待你审批`,
					body: `${label}${subject ? `：${subject}` : ''}`,
					tag: entry.key,
					path: `/members/${encodeURIComponent(entry.memberId)}`,
					openOverview: true,
				});
			} else {
				this.publish({
					kind: 'takeover',
					title: `${name} 请你接管终端 ${entry.terminalId}`,
					body: entry.request,
					tag: entry.key,
					openTerminalId: entry.terminalId,
				});
			}
		}
	}

	private checkMessage(messageId: number, memberIds: readonly string[]): void {
		const settings = this.store.snapshot().settings;
		if (settings.messageNotifications === 'off') return;
		const message = this.messages.get(messageId);
		if (!message) return;
		const allMembers = this.members.list();
		const humans = notifyHumanIds(allMembers, settings.notifyHumans);
		const receivers = memberIds.filter(memberId => humans.has(memberId));
		if (receivers.length === 0) return;
		const group = message.conversation.kind === 'group';
		const mentions = (memberId: string) => message.mentionAll || message.mentionedMemberIds.includes(memberId);
		const candidates = receivers.filter(memberId => memberId !== message.senderMemberId && (settings.messageNotifications === 'all' || !group || mentions(memberId)));
		const human = candidates.find(mentions) ?? candidates[0];
		if (!human) return;
		const byId = new Map(allMembers.map(member => [member.memberId, member]));
		const sender = byId.get(message.senderMemberId)?.name ?? '未知成员';
		const key = refKey(message.conversation);
		const title = group ? this.groups.name(message.conversation.groupId) ?? '群聊' : sender;
		const preview = messagePreview(message, byId);
		const body = group ? `${mentions(human) ? `[有人@${byId.get(human)?.name ?? ''}] ` : ''}${sender}：${preview}` : preview;
		this.publish({
			kind: 'message',
			title,
			body,
			tag: `message-${human}-${key}`,
			path: conversationPath(human, refTarget(message.conversation, human), message.messageId),
		});
	}

	private currentMemberStates(): Map<string, string> {
		const states = new Map<string, string>();
		for (const member of this.members.list()) {
			if (member.type !== 'ai' || member.deleted) continue;
			let status: string;
			if (this.runs.isRunning(member.memberId)) status = this.approvals.hasPending(member.memberId) ? 'waiting_approval' : 'running';
			else if (member.paused) status = 'paused';
			else status = this.runs.stopReason(member.memberId)?.status ?? 'idle';
			states.set(member.memberId, status);
		}
		return states;
	}

	private failedMembersNow(): Set<string> {
		return new Set([...this.currentMemberStates().entries()].filter(([, status]) => status === 'failed').map(([memberId]) => memberId));
	}

	private checkFailures(): void {
		const failed = this.failedMembersNow();
		const fresh = [...failed].filter(memberId => !this.failedMembers.has(memberId));
		this.failedMembers = failed;
		if (!this.store.snapshot().settings.failureNotifications) return;
		for (const memberId of fresh) {
			const name = this.members.get(memberId)?.name ?? '成员';
			const error = this.runs.stopReason(memberId)?.error ?? '';
			this.publish({
				kind: 'failure',
				title: `${name} 因出错停止`,
				body: error,
				tag: `failed-${memberId}`,
				path: `/members/${encodeURIComponent(memberId)}`,
			});
		}
	}

	private publish(input: Omit<IDesktopNotification, 'id'>): void {
		const notification: IDesktopNotification = { ...input, id: this.nextId++ };
		this.recent.push(notification);
		if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
		for (const listener of [...this.subscribers]) {
			try {
				listener(notification);
			} catch (error) {
				console.warn(`推送桌面通知失败：${errorMessage(error)}`);
			}
		}
	}
}

/** 工具的短名：和网页端的 useToolLabel 一致。 */
export function toolLabel(tools: Tools, name: string): string {
	const catalog = tools.list();
	const own = catalog.find(tool => tool.name === name)?.label;
	if (own !== null && own !== undefined) return own;
	const grouped = catalog.flatMap(tool => tool.groupTools).find(tool => tool.name === name)?.label;
	if (grouped !== null && grouped !== undefined) return grouped;
	return name.includes('__') ? 'MCP 工具' : name;
}

/** 终端的输入显示成看得见的样子：和网页端 approvalText.ts 一致。 */
export function showKeys(input: string): string {
	return input.replace(/\r\n|\r|\n/g, '⏎\n').replace(/\n$/, '').replace(/[\x00-\x08\x0B-\x1F\x7F]/g, char => {
		const code = char.charCodeAt(0);
		if (code === 0x1b) return '⎋';
		if (code === 0x7f) return '⌫';
		if (code >= 1 && code <= 26) return `⌃${String.fromCharCode(64 + code)}`;
		return `\\x${code.toString(16).padStart(2, '0')}`;
	});
}

const BROWSER_ACTIONS: Record<string, string | undefined> = { click: '点击', type: '输入', press: '按键', select: '选择', evaluate: '执行脚本' };

/** 截到最多 max 个字符，末尾用单个省略号，和网页端 clip 一致。 */
function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 通知里写这次审批要做什么：和网页端 approvalSubject 一致。 */
export function approvalSubject(name: string, args: unknown): string {
	const record = isRecord(args) ? args : {};
	const text = (key: string) => typeof record[key] === 'string' ? record[key] : '';
	switch (name) {
		case 'shell':
			return clip(firstLine(text('command')), 120);
		case 'terminal':
			return clip(firstLine(showKeys(text('input'))), 120);
		case 'write_file':
		case 'edit_file':
			return clip(text('path'), 120);
		case 'browser':
			return clip([BROWSER_ACTIONS[text('action')] ?? text('action'), text('element') || text('ref')].filter(Boolean).join(' '), 120);
		default:
			return clip(Object.entries(record).filter(([, value]) => value !== undefined && value !== null && value !== '')
				.map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' · '), 120);
	}
}

function firstLine(text: string): string {
	return text.split('\n').find(line => line.trim())?.trim() ?? '';
}

/** 一条消息的一行预览：和网页端 chat/preview.ts 一致。 */
export function messagePreview(message: IMessage, memberById: Map<string, IMember>): string {
	const text = message.text.replace(/\s+/g, ' ').trim();
	const files = message.attachments.map(attachment => attachment.kind === 'image' ? '[图片]' : `[文件] ${attachment.name}`).join(' ');
	return [text, files].filter(Boolean).join(' ');
}

/** 要提醒的真人：设置里勾的；null 时只有第一个真人。和网页端 notifyHumanIds 一致。 */
export function notifyHumanIds(members: readonly IMember[], chosen: readonly string[] | null): ReadonlySet<string> {
	if (chosen !== null) return new Set(chosen.filter(id => members.some(member => member.memberId === id && member.type === 'human')));
	const first = members.filter(member => member.type === 'human').reduce<IMember | undefined>((found, member) => !found || member.createdAt < found.createdAt ? member : found, undefined);
	return new Set(first ? [first.memberId] : []);
}

function refKey(ref: ConversationRef): string {
	return ref.kind === 'direct' ? `D:${[...ref.memberIds].sort().join(':')}` : `G:${ref.groupId}`;
}

function refTarget(ref: ConversationRef, viewerMemberId: string): { readonly kind: 'direct'; readonly memberId: string } | { readonly kind: 'group'; readonly groupId: string } {
	if (ref.kind === 'group') return { kind: 'group', groupId: ref.groupId };
	return { kind: 'direct', memberId: ref.memberIds.find(id => id !== viewerMemberId) ?? viewerMemberId };
}

function conversationPath(perspectiveId: string, target: { readonly kind: 'direct'; readonly memberId: string } | { readonly kind: 'group'; readonly groupId: string }, messageId?: number): string {
	const path = `/as/${perspectiveId}/${target.kind}/${target.kind === 'direct' ? target.memberId : target.groupId}`;
	return messageId === undefined ? path : `${path}?message=${messageId}`;
}
