import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { invalid } from '../common/errors.ts';
import { isRecord, parseJson } from '../common/json.ts';

export type MessageNotificationMode = 'off' | 'mentions' | 'all';

/** 一个运行时的通知设置：待处理、成员出错、真人消息的提醒方式，以及要提醒哪些真人。 */
export interface INotificationSettings {
	readonly inboxNotifications: boolean;
	readonly failureNotifications: boolean;
	readonly messageNotifications: MessageNotificationMode;
	/** 要提醒的真人；null 表示默认只提醒第一个真人。 */
	readonly notifyHumans: readonly string[] | null;
	/** 主动订阅停止提醒的 AI 成员。 */
	readonly stopReminderMemberIds: readonly string[];
}

export interface INotificationSettingsSnapshot {
	readonly settings: INotificationSettings;
	readonly initialized: boolean;
}

export const DEFAULT_NOTIFICATION_SETTINGS: INotificationSettings = {
	inboxNotifications: true,
	failureNotifications: true,
	messageNotifications: 'off',
	notifyHumans: null,
	stopReminderMemberIds: [],
};

const MESSAGE_MODES: readonly MessageNotificationMode[] = ['off', 'mentions', 'all'];

/** 通知设置存在数据目录的 notifications.json；文件不存在时用默认值，第一次保存后标记为已初始化。 */
export class NotificationSettingsStore {
	private readonly path: string | undefined;
	private settings: INotificationSettings;
	private initialized: boolean;

	constructor(path: string | undefined) {
		this.path = path;
		this.settings = DEFAULT_NOTIFICATION_SETTINGS;
		this.initialized = false;
		if (!path || !existsSync(path)) return;
		try {
			const parsed = parseJson(readFileSync(path, 'utf8'));
			this.settings = parseSettings(parsed, DEFAULT_NOTIFICATION_SETTINGS);
			this.initialized = true;
		} catch (error) {
			console.warn(`通知设置读取失败，按默认值处理：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	snapshot(): INotificationSettingsSnapshot {
		return { settings: { ...this.settings, notifyHumans: this.settings.notifyHumans === null ? null : [...this.settings.notifyHumans], stopReminderMemberIds: [...this.settings.stopReminderMemberIds] }, initialized: this.initialized };
	}

	/** 更新设置：只改请求里给出的字段，校验通过后写回文件。 */
	update(input: unknown): INotificationSettingsSnapshot {
		if (!isRecord(input)) throw invalid('通知设置必须是对象');
		const next = parseSettings(input, this.settings);
		if (this.path) writeFileSync(this.path, `${JSON.stringify({ version: 1, ...next }, null, '\t')}\n`);
		this.settings = next;
		this.initialized = true;
		return this.snapshot();
	}
}

/** 按字段解析设置：没给的字段用 fallback，给了但不合法时报错。 */
export function parseSettings(input: unknown, fallback: INotificationSettings): INotificationSettings {
	if (!isRecord(input)) throw invalid('通知设置必须是对象');
	let inboxNotifications = fallback.inboxNotifications;
	let failureNotifications = fallback.failureNotifications;
	let messageNotifications = fallback.messageNotifications;
	let notifyHumans = fallback.notifyHumans;
	let stopReminderMemberIds = fallback.stopReminderMemberIds;
	if ('inboxNotifications' in input) {
		if (typeof input.inboxNotifications !== 'boolean') throw invalid('inboxNotifications 必须是布尔值');
		inboxNotifications = input.inboxNotifications;
	}
	if ('failureNotifications' in input) {
		if (typeof input.failureNotifications !== 'boolean') throw invalid('failureNotifications 必须是布尔值');
		failureNotifications = input.failureNotifications;
	}
	if ('messageNotifications' in input) {
		if (!MESSAGE_MODES.includes(input.messageNotifications as MessageNotificationMode)) throw invalid('messageNotifications 只能是 off、mentions 或 all');
		messageNotifications = input.messageNotifications as MessageNotificationMode;
	}
	if ('notifyHumans' in input) {
		const value = input.notifyHumans;
		if (value !== null) {
			if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw invalid('notifyHumans 必须是字符串数组或 null');
			notifyHumans = [...new Set(value)];
		} else {
			notifyHumans = null;
		}
	}
	if ('stopReminderMemberIds' in input) {
		const value = input.stopReminderMemberIds;
		if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) throw invalid('stopReminderMemberIds 必须是字符串数组');
		stopReminderMemberIds = [...new Set(value)];
	}
	return { inboxNotifications, failureNotifications, messageNotifications, notifyHumans, stopReminderMemberIds };
}
