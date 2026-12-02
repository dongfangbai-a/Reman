import { invalid } from '../../common/errors.ts';
import { promptText } from '../../prompts/index.ts';
import { clipEnd } from '../../common/text.ts';
import { compactDuration, RECENT_LINES, recentOutput } from '../backgroundText.ts';
import type { LiveOutputs } from '../liveOutputs.ts';
import type { ITask, Tasks } from '../tasks.ts';
import type { ITool } from '../tools.ts';

/** 「做什么」最多写多少字。 */
const CALL_CHARS = 200;

/** 正在运行的后台任务。 */
export interface IRunningTask {
	readonly taskId: string;
	readonly toolName: string;
	/** 做什么：shell 是命令，terminal 的等待写等哪个终端、什么时候结束，其他工具是参数 JSON，长的截断。 */
	readonly call: string;
	readonly runningSeconds: number;
	/** 还剩多少秒到时限；没有时限的工具是 null。shell 到时被结束；terminal 的等待到时只是不再等，见 returnsOnTimeout。 */
	readonly timeoutInSeconds: number | null;
	/** 到时限时只是返回、程序继续运行（terminal 的等待）；到时被结束的是 false。 */
	readonly returnsOnTimeout: boolean;
	/** shell 到目前为止输出的最后几行；别的工具没有执行中的输出，是 null。 */
	readonly recentOutput: string | null;
}

/**
 * 查看或取消自己的后台任务。list 返回正在运行的任务，cancel 等任务结束，返回一句说明和取消前的输出。
 * 只有工具名和编号时判断不了哪个该停：写上做什么、运行了多久和最近的输出，才分得清是卡住了还是在正常干活。
 * 还剩多久超时也写上：压缩之后回来一查，就知道服务快被结束了，要不要重启自己决定。
 * timeoutOf 给出这次调用最多运行多久（毫秒），没有超时的工具是 undefined。
 * statusOf 是工具自己说这个任务在做什么、最晚什么时刻结束（见 ITool.taskStatus），有的话用它的：terminal 的等待最晚结束的时刻会顺延。
 */
export function createManageBackgroundTasksTool(
	tasks: Tasks, liveOutputs: LiveOutputs, timeoutOf: (toolName: string, args: Record<string, unknown>) => number | undefined,
	statusOf: (toolName: string, taskId: string) => { readonly summary: string; readonly returnsAt: number } | undefined = () => undefined,
): ITool<IRunningTask[] | string> {
	return {
		name: 'manage_background_tasks',
		label: '管理后台任务',
		progressive: true,
		description: promptText().tools.manageBackgroundTasks.description,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['list', 'cancel'], description: promptText().tools.manageBackgroundTasks.action },
				task_id: { type: 'string', description: promptText().tools.manageBackgroundTasks.taskId },
			},
			required: ['action'],
			additionalProperties: false,
		},
		returns: '{ taskId: string; toolName: string; call: string; runningSeconds: number; timeoutInSeconds: number | null; returnsOnTimeout: boolean; recentOutput: string | null }[] | string',
		execute(context, args) {
			if (args['action'] === 'list') {
				const now = Date.now();
				return tasks.list(context.memberId, { runningOnly: true }).map(task => {
					const status = statusOf(task.toolName, task.taskId);
					const timeoutMs = status ? undefined : timeoutOf(task.toolName, (task.arguments ?? {}) as Record<string, unknown>);
					const endsAt = status ? status.returnsAt : timeoutMs === undefined ? undefined : task.startedAt + timeoutMs;
					return {
						taskId: task.taskId,
						toolName: task.toolName,
						call: status ? status.summary : describeCall(task),
						runningSeconds: Math.round((now - task.startedAt) / 1000),
						timeoutInSeconds: endsAt === undefined ? null : Math.max(0, Math.round((endsAt - now) / 1000)),
						returnsOnTimeout: status !== undefined,
						recentOutput: recentOutput(liveOutputs.read(task.runId, task.callId)?.output),
					};
				});
			}
			if (args['action'] === 'cancel') {
				const taskId = args['task_id'];
				if (typeof taskId !== 'string' || !taskId) throw invalid(promptText().tools.manageBackgroundTasks.errorTaskId);
				const t = promptText().tools.manageBackgroundTasks;
				return tasks.cancelOwn(taskId, context.memberId, context.signal).then(output =>
					output === undefined ? t.cancelledPending(taskId)
					: output ? t.cancelledWithOutput(taskId, output)
						: t.cancelledNoOutput(taskId));
			}
			throw invalid(promptText().tools.manageBackgroundTasks.errorAction);
		},
		format(result) {
			if (typeof result === 'string') return result;
			if (result.length === 0) return promptText().tools.manageBackgroundTasks.none;
			return result.map(task => [
				(() => { const b = promptText().tools.manageBackgroundTasks; return b.item(task.taskId, task.toolName, task.returnsOnTimeout ? b.phaseWaiting : b.phaseRunning, compactDuration(task.runningSeconds), timeLeft(task)); })(),
				promptText().tools.manageBackgroundTasks.content(task.call),
				...task.recentOutput === null ? []
					: task.recentOutput ? [promptText().tools.manageBackgroundTasks.recentHead(RECENT_LINES), ...task.recentOutput.split('\n').map(line => promptText().tools.manageBackgroundTasks.recentLine(line))]
						: [promptText().tools.manageBackgroundTasks.recentEmpty],
			].join('\n')).join('\n');
		},
	};
}

/** 还剩多久到时限：到时被结束的写「1m40s 后超时」，到时只是返回的写「最晚 21m40s 后返回」。 */
function timeLeft(task: IRunningTask): string {
	if (task.timeoutInSeconds === null) return '';
	const b = promptText().tools.manageBackgroundTasks;
	if (task.returnsOnTimeout) return task.timeoutInSeconds > 0 ? b.returnsBy(compactDuration(task.timeoutInSeconds)) : b.returning;
	return task.timeoutInSeconds > 0 ? b.timesOutAfter(compactDuration(task.timeoutInSeconds)) : b.timingOut;
}

/** 做什么：shell 写命令，其他工具写参数 JSON；长的截断。 */
function describeCall(task: ITask): string {
	const args = task.arguments as Record<string, unknown> | null;
	const text = task.toolName === 'shell' && typeof args?.['command'] === 'string' ? args['command'] : JSON.stringify(task.arguments);
	return clipEnd(text, CALL_CHARS);
}
