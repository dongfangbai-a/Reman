import { invalid } from '../../common/errors.ts';
import { formatDuration } from '../../common/time.ts';
import { describeReminder, MAX_DELAY_SECONDS, MAX_NOTE_LENGTH, MAX_REMINDERS, type IReminder, type Reminders } from '../../reminders/reminders.ts';
import { promptText } from '../../prompts/index.ts';
import type { ITool } from '../tools.ts';

export const MANAGE_REMINDERS_TOOL_NAME = 'manage_reminders';

/** 定时：到点时唤醒自己，按当时写下的 note 去做。 */
export function createManageRemindersTool(reminders: Reminders): ITool<IReminder | IReminder[]> {
	// 结果给脚本的是定时本身；直接调用时的文字要说明做了什么，记在这里。
	const texts = new WeakMap<IReminder, string>();
	const done = (reminder: IReminder, text: string) => (texts.set(reminder, text), reminder);
	const t = promptText().tools.reminders;
	const saved = (verb: string, reminder: IReminder) => done(reminder, t.saved(verb, describeReminder(reminder), until(reminder.nextAt)));
	return {
		name: MANAGE_REMINDERS_TOOL_NAME,
		label: '管理定时提醒',
		progressive: true,
		defaultPolicy: 'allow',
		approvable: false,
		description: t.description,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['add', 'update', 'cancel', 'list'], description: t.action },
				reminder_id: { type: 'string', description: t.reminderId },
				time: { type: 'string', description: t.time },
				delay_seconds: { type: 'integer', minimum: 1, maximum: MAX_DELAY_SECONDS, description: t.delay },
				timezone: { type: 'string', description: t.timezone },
				repeat: { type: 'string', enum: ['none', 'day', 'weekday', 'week'], description: t.repeat },
				week_days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: t.weekDays },
				note: { type: 'string', description: t.note(MAX_NOTE_LENGTH) },
			},
			required: ['action'],
			additionalProperties: false,
		},
		returns: '{ reminderId: string; when: string; timeZone: string; next: string; note: string } | { reminderId: string; when: string; timeZone: string; next: string; note: string }[]',
		execute(context, args) {
			const { action, reminder_id: reminderId, time, delay_seconds, timezone, repeat, week_days, note } = args;
			const input = { time, delay_seconds, timezone, repeat, week_days, note };
			switch (action) {
				case 'list': return reminders.list(context.memberId);
				case 'add': return saved(t.created, reminders.add(context.memberId, input));
				case 'update': return saved(t.updated, reminders.update(context.memberId, requireId(reminderId), input));
				case 'cancel': {
					const reminder = reminders.cancel(requireId(reminderId), context.memberId);
					return done(reminder, t.cancelled(describeReminder(reminder)));
				}
				default: throw invalid(t.badAction);
			}
		},
		format(result) {
			if (Array.isArray(result)) {
				if (result.length === 0) return t.none;
				// 每个定时一行，下面缩进写记下的事；多行的 note 每行都缩进，不和下一个定时混在一起。
				const lines = result.flatMap(reminder => [t.listItem(describeReminder(reminder)), t.noteLine(reminder.note.replace(/\n/g, '\n  '))]);
				return [t.listHead(MAX_REMINDERS), ...lines].join('\n');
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
	if (typeof reminderId !== 'string' || !reminderId) throw invalid(promptText().tools.reminders.missingId);
	return reminderId;
}
