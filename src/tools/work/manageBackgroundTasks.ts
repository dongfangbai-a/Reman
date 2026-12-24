import { invalid } from '../../common/errors.ts';
import { clipEnd } from '../../common/text.ts';
import { compactDuration, RECENT_LINES, recentOutput } from '../backgroundText.ts';
import type { LiveOutputs } from '../liveOutputs.ts';
import type { ITask, Tasks } from '../tasks.ts';
import type { ITool } from '../tools.ts';

const manageBackgroundTasksDescription = 'View or cancel your background tasks. Tool calls that take a long time become background tasks automatically, and the result is delivered to you as new content when they finish.';

const formatRepeatedList = (times: number, running: boolean) => running
	? `System notice: you have checked background tasks ${times} times in a row. Their results are pushed to you automatically when they finish; there is no need to keep checking. Do other work or end this reply and wait; ending it does not affect the background tasks. To cancel a task, call cancel.`
	: `System notice: you have checked background tasks ${times} times in a row, and none are running; there is no need to keep checking.`;

/** 「做什么」最多写多少字。 */
const CALL_CHARS = 200;
/** 同一次运行里连续看几次正在运行的任务、任务集合没有变，就提示不必反复查看。 */
const LIST_READS_BEFORE_HINT = 3;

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
	/** 每个成员在当前运行里连续 list 了几次、这次运行提示过没有；任务集合变了就重新数。 */
	const listReads = new Map<string, { runId: number; fingerprint: string; count: number; hinted: boolean }>();
	/** 本次 list 结果之后要追加的系统提示；只作为内部元数据，不写进列表正文。 */
	const noticesByResult = new WeakMap<IRunningTask[], readonly string[]>();
	return {
		name: 'manage_background_tasks',
		label: '管理后台任务',
		progressive: true,
		description: manageBackgroundTasksDescription,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['list', 'cancel'], description: 'list lists the running background tasks; cancel cancels one task' },
				task_id: { type: 'string', description: 'required for cancel: the background task ID (starts with B_)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		returns: '{ taskId: string; toolName: string; call: string; runningSeconds: number; timeoutInSeconds: number | null; returnsOnTimeout: boolean; recentOutput: string | null }[] | string',
		execute(context, args) {
			if (args['action'] === 'list') {
				const now = Date.now();
				const running = tasks.list(context.memberId, { runningOnly: true });
				let notice: string | undefined;
				const runId = context.call?.runId;
				if (runId !== undefined) {
					const fingerprint = running.map(task => task.taskId).sort().join('\n');
					const last = listReads.get(context.memberId);
					let state: { runId: number; fingerprint: string; count: number; hinted: boolean };
					if (!last || last.runId !== runId) {
						state = { runId, fingerprint, count: 1, hinted: false };
						listReads.set(context.memberId, state);
					} else if (last.fingerprint !== fingerprint) {
						last.fingerprint = fingerprint;
						last.count = 1;
						state = last;
					} else {
						last.count++;
						state = last;
					}
					if (state.count >= LIST_READS_BEFORE_HINT && !state.hinted) {
						state.hinted = true;
						notice = formatRepeatedList(LIST_READS_BEFORE_HINT, running.length > 0);
					}
				}
				const result = running.map(task => {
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
				if (notice) noticesByResult.set(result, [notice]);
				return result;
			}
			if (args['action'] === 'cancel') {
				listReads.delete(context.memberId);
				const taskId = args['task_id'];
				if (typeof taskId !== 'string' || !taskId) throw invalid('cancel requires task_id');
				return tasks.cancelOwn(taskId, context.memberId, context.signal).then(output =>
					output === undefined ? `Cancelled background task ${taskId}; it is finishing. When it is done, the output from before the cancellation is delivered to you as new content.`
					: output ? `Cancelled background task ${taskId}; output before the cancellation:\n${output}`
						: `Cancelled background task ${taskId}; there was no output before the cancellation.`);
			}
			throw invalid('action must be list or cancel');
		},
		format(result) {
			if (typeof result === 'string') return result;
			const text = result.length === 0 ? 'No background tasks are running' : result.map(task => [
				`- ${task.taskId}: ${task.toolName}, ${task.returnsOnTimeout ? 'waiting for' : 'running for'} ${compactDuration(task.runningSeconds)}${timeLeft(task)}`,
				`  Content: ${task.call}`,
				...task.recentOutput === null ? []
					: task.recentOutput ? [`  Recent output (last ${RECENT_LINES} lines at most):`, ...task.recentOutput.split('\n').map(line => `    ${line}`)]
						: ['  Recent output: (nothing yet)'],
			].join('\n')).join('\n');
			const notices = noticesByResult.get(result);
			return notices?.length ? { text, images: [], notices } : text;
		},
	};
}

/** 还剩多久到时限：到时被结束的写「1m40s 后超时」，到时只是返回的写「最晚 21m40s 后返回」。 */
function timeLeft(task: IRunningTask): string {
	if (task.timeoutInSeconds === null) return '';
	if (task.returnsOnTimeout) return task.timeoutInSeconds > 0 ? `, returns at the latest in ${compactDuration(task.timeoutInSeconds)}` : ', returns soon';
	return task.timeoutInSeconds > 0 ? `, times out in ${compactDuration(task.timeoutInSeconds)}` : ', timing out soon';
}

/** 做什么：shell 写命令，其他工具写参数 JSON；长的截断。 */
function describeCall(task: ITask): string {
	const args = task.arguments as Record<string, unknown> | null;
	const text = task.toolName === 'shell' && typeof args?.['command'] === 'string' ? args['command'] : JSON.stringify(task.arguments);
	return clipEnd(text, CALL_CHARS);
}
