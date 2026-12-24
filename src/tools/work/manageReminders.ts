import { invalid } from '../../common/errors.ts';
import { formatDuration, formatLocal, localTime } from '../../common/time.ts';
import { reminderSchedule, MAX_DELAY_SECONDS, MAX_NOTE_LENGTH, MAX_REMINDERS, type IReminder, type Reminders } from '../../reminders/reminders.ts';
import type { ITool } from '../tools.ts';

/*
在将来的某个时间提醒你做一件事，例如用户要求你明早 6 点查询天气并告知。
新建定时只是记录下来，当前不会执行任何操作；到时间后系统会提醒你，发送一条「定时已到时间」的提示并附上你写的 note，届时再按 note 执行。
时间按定时自身的时区计算；用户所说的是其他地区的时间时，用 timezone 指明。
**/
const remindersDescription = ['Remind yourself to do something at a future time, for example when the user asks you to check the weather at 6 tomorrow morning and tell them.', 'Creating a reminder only records it; nothing runs now. When the time comes the runtime reminds you with a reminder-is-due notice that carries your note, and you act on the note then.', 'Times use the reminder’s time zone. When the user means a time in another region, say so with timezone.'].join('\n');

export const MANAGE_REMINDERS_TOOL_NAME = 'manage_reminders';

function forModel(reminder: IReminder): IReminder {
	return { ...reminder, when: reminderSchedule(reminder), next: formatLocal(localTime(reminder.nextAt, reminder.timeZone)) };
}

function describeReminder(reminder: IReminder): string {
	const next = reminder.repeat === 'none' ? '' : `, next at ${reminder.next}`;
	return `${reminder.reminderId} | ${reminder.when} (${reminder.timeZone})${next}`;
}

/** 定时：到点时唤醒自己，按当时写下的 note 去做。 */
export function createManageRemindersTool(reminders: Reminders): ITool<IReminder | IReminder[]> {
	// 结果给脚本的是定时本身；直接调用时的文字要说明做了什么，记在这里。
	const texts = new WeakMap<IReminder, string>();
	const done = (reminder: IReminder, text: string) => (texts.set(reminder, text), reminder);
	const saved = (verb: string, reminder: IReminder) => done(reminder, `${verb} ${describeReminder(reminder)}; due in about ${until(reminder.nextAt)}. The runtime will remind you then.`);
	return {
		name: MANAGE_REMINDERS_TOOL_NAME,
		label: '管理定时提醒',
		progressive: true,
		defaultPolicy: 'allow',
		approvable: false,
		description: remindersDescription,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['add', 'update', 'cancel', 'list'], description: 'add to create; update to change; cancel to cancel; list to list your reminders' },
				reminder_id: { type: 'string', description: 'required for update and cancel: the reminder ID (starts with R_)' },
				time: { type: 'string', description: 'For a one-off reminder write the date and time, e.g. 2026-11-02 06:00; for a repeating reminder write only the time, e.g. 06:00; seconds are allowed, e.g. 06:00:30' },
				delay_seconds: { type: 'integer', minimum: 1, maximum: MAX_DELAY_SECONDS, description: 'Use when the user gives a relative time (such as in 3 minutes), in seconds, e.g. 180, counted from now; only for one-off reminders, and only one of time or delay_seconds may be given' },
				timezone: { type: 'string', description: 'IANA time zone name, e.g. America/Chicago; when omitted on creation the current zone of the machine running the runtime is used, usually the zone of the most recent full time in the context' },
				repeat: { type: 'string', enum: ['none', 'day', 'weekday', 'week'], description: 'none: once only (default); day: every day; weekday: Monday to Friday; week: the days given in week_days' },
				week_days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'which days of the week when repeat is week; 1 is Monday, 7 is Sunday' },
				note: { type: 'string', description: `What to do when the time comes, written for your future self: what to do, whom to tell the result, and in which conversation. At most ${MAX_NOTE_LENGTH} characters` },
			},
			required: ['action'],
			additionalProperties: false,
		},
		returns: '{ reminderId: string; when: string; timeZone: string; next: string; note: string } | { reminderId: string; when: string; timeZone: string; next: string; note: string }[]',
		execute(context, args) {
			const { action, reminder_id: reminderId, time, delay_seconds, timezone, repeat, week_days, note } = args;
			const input = { time, delay_seconds, timezone, repeat, week_days, note };
			switch (action) {
				case 'list': return reminders.list(context.memberId).map(forModel);
				case 'add': return saved('Created reminder', forModel(reminders.add(context.memberId, input)));
				case 'update': return saved('Updated reminder', forModel(reminders.update(context.memberId, requireId(reminderId), input)));
				case 'cancel': {
					const reminder = forModel(reminders.cancel(requireId(reminderId), context.memberId));
					return done(reminder, `Cancelled reminder ${describeReminder(reminder)}`);
				}
				default: throw invalid('action must be add, update, cancel or list');
			}
		},
		format(result) {
			if (Array.isArray(result)) {
				if (result.length === 0) return 'No reminders';
				// 每个定时一行，下面缩进写记下的事；多行的 note 每行都缩进，不和下一个定时混在一起。
				const lines = result.flatMap(reminder => [`- ${describeReminder(reminder)}`, `  Note: ${reminder.note.replace(/\n/g, '\n  ')}`]);
				return [`Your reminders (at most ${MAX_REMINDERS}):`, ...lines].join('\n');
			}
			return texts.get(result) ?? describeReminder(result);
		},
	};
}

/** 离 at 还有多久：不到 1 小时写到秒，按整秒往上取；再长的按整分钟往上取，往下取会把「5 小时后」说成「还有约 4 小时 59 分钟」。 */
function until(at: number): string {
	const ms = at - Date.now();
	if (ms < 3600_000) return formatDuration(Math.ceil(ms / 1000) * 1000, true);
	return formatDuration(Math.ceil(ms / 60_000) * 60_000);
}

function requireId(reminderId: unknown): string {
	if (typeof reminderId !== 'string' || !reminderId) throw invalid('reminder_id is required');
	return reminderId;
}
