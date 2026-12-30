import type { IMemberActivity, IMemberState } from '../api/types.ts';
import { firstLine } from '../lib/format.ts';
import { isRecord, unwrapCall } from '../lib/toolCall.ts';

/** 统计行只用短状态，过程行和成员预览还可以带上命令、路径等细节。 */
export interface IStep {
	readonly verb: string;
	readonly detail?: string;
	/** 正在描述的那次调用，过程汇总不再重复计数。 */
	readonly callId?: string;
	readonly count?: number;
	readonly waiting?: boolean;
	/** 重试期间省略重复的次数图标；发起前有倒计时，收到输出信号后恢复普通状态。 */
	readonly retry?: { readonly at?: number };
	/** 跨请求、审批和重试边界时不能沿用上一步的状态。 */
	readonly immediate?: boolean;
}

export const RUNNING: IStep = { verb: '运行中' };
const WAITING: IStep = { verb: '等待审批', waiting: true, immediate: true };
const INITIALIZING: IStep = { verb: '初始化沙箱', immediate: true };
const RESPONSE: IStep = { verb: '等待响应', immediate: true };
export const THINKING: IStep = { verb: '思考中' };
const OUTPUT: IStep = { verb: '输出中' };

const WRITING_CALLS = new Map([
	['shell', '编写命令'], ['run_tool_script', '编写脚本'], ['write_file', '写入文件'], ['edit_file', '修改文件'], ['send_message', '编写消息'],
]);
const SHORT_CALLS = new Map([
	['send_message', '发送消息'], ['write_file', '写入文件'], ['edit_file', '修改文件'], ['view_image', '查看图片'], ['read_skill', '读取技能'],
	['search_history', '查找历史'], ['manage_group', '管理群聊'], ['manage_background_tasks', '管理后台任务'], ['manage_reminders', '管理定时'],
	['manage_memory', '更新记忆'], ['update_plan', '更新计划'], ['sub_members', '管理下属'],
]);

export function stepLabel(step: IStep, now: number): string {
	if (step.retry?.at === undefined) return step.verb;
	const seconds = Math.ceil((step.retry.at - now) / 1000);
	return seconds > 0 ? `${seconds} 秒后重试` : '准备重试';
}

export function optimizationLabel(request: IMemberActivity['optimizationRequest']): string {
	return request === 2 ? '重新整理' : '整理中';
}

/** 请求已发出才等待响应。无法观察的思考不猜测；重试一旦开始输出，优先显示实际输出类型。 */
export function requestStep({ request, output }: Pick<IMemberActivity, 'request' | 'output'>): IStep | undefined {
	if (!request || request.discard) return;
	if (request.retry) return { verb: '等待重试', retry: { at: request.retry.at }, immediate: true };
	if (output?.type === 'reasoning') return THINKING;
	if (output?.type === 'text') return OUTPUT;
	if (output?.type === 'call') return { verb: WRITING_CALLS.get(output.name ?? '') ?? '生成参数' };
	if (request.attempt > 1) return { verb: `第 ${request.attempt - 1} 次重试`, retry: {}, immediate: true };
	// 旧运行时有时只报告 streaming，没有细分类型。
	return request.streaming ? OUTPUT : RESPONSE;
}

export function targetStep(state: Pick<IMemberState, 'status' | 'activity'>, labels: ReadonlyMap<string, string | null>): IStep {
	if (state.status === 'waiting_approval') return WAITING;
	const activity = state.activity;
	if (!activity) return RUNNING;
	if (activity.phase === 'model') return requestStep(activity) ?? RUNNING;
	if (activity.phase === 'optimizing') {
		const step = requestStep(activity);
		if (step?.retry) return step;
		return { verb: optimizationLabel(activity.optimizationRequest), immediate: true };
	}
	if (activity.calls.some(call => call.sandboxInitializing)) return INITIALIZING;
	// 并行时优先显示命令等长任务，不让瞬间完成的内置工具遮住它。
	let first: IStep | undefined;
	let quick: IStep | undefined;
	let count = 0;
	for (const call of activity.calls) {
		const { name, args, describe } = unwrapCall(call.name, call.args);
		const short = describe ? '查看工具说明' : SHORT_CALLS.get(name);
		if (short) {
			quick ??= { verb: short, callId: call.callId };
			continue;
		}
		first ??= { ...describeCall(name, args, labels), callId: call.callId };
		count++;
	}
	return first ? { ...first, count } : quick ?? RUNNING;
}

function describeCall(name: string, args: unknown, labels: ReadonlyMap<string, string | null>): IStep {
	const record = isRecord(args) ? args : {};
	const text = (key: string) => typeof record[key] === 'string' ? firstLine(record[key]) : undefined;
	switch (name) {
		case 'shell': return { verb: '执行命令', detail: text('command') };
		case 'run_tool_script': return { verb: '执行脚本' };
		case 'read_pdf': return { verb: '读取 PDF', detail: text('path') };
		case 'terminal': return { verb: '使用终端' };
		case 'browser': return record['action'] === 'open' ? { verb: '打开网页', detail: text('url') } : { verb: '操作浏览器' };
		default: {
			const label = labels.get(name)?.trim();
			if (label && label.length <= 8) return { verb: label };
			return { verb: '调用工具', detail: label || name };
		}
	}
}
