// 接口里用到、而运行时其他模块没有的类型。只放类型，前端直接引用。
import type { IMessage } from '../messages/messages.ts';
import type { WorkState } from '../members/work.ts';
import type { IMemberActivity } from '../runs/runs.ts';
import type { IRunIssue } from '../runs/requestDiagnostics.ts';
import type { IScheduledRetry } from '../runs/scheduling.ts';
import type { TimelineItem } from '../timeline/timeline.ts';

/** 时间线条目；消息条目带上消息内容。 */
export type TimelineEntry = Exclude<TimelineItem, { kind: 'message' }> | (Extract<TimelineItem, { kind: 'message' }> & { readonly message: IMessage });

export type MemberStatus = 'idle' | 'running' | 'waiting_approval' | 'paused' | 'failed' | 'interrupted';

/**
 * AI 成员的状态。failed 是最近一次运行出错停止，interrupted 是运行停在了工具结果上（如运行时退出时中断），error 是原因，
 * 两种都可以重试；正在运行时 activity 是在做什么。
 */
export interface IMemberState {
	readonly scheduledRetry: IScheduledRetry | null;
	readonly retry: { readonly runId: number | null; readonly canRetry: boolean; readonly canSchedule: boolean; readonly problem: string | null };
	/** 整理冷却期间才有，时间为毫秒时间戳。低占用失败仅冷却自动整理。 */
	readonly compactionCooldown?: { readonly until: number; readonly blocksReplies: boolean };
	readonly memberId: string;
	/** 运行时算的工作状态：running / optimizing / waiting_tasks / pending / quiescent（彻底空闲）。不跟着 status 重取时用 work.changed 事件更新。 */
	readonly state: WorkState;
	readonly status: MemberStatus;
	readonly error: string | null;
	readonly issue?: IRunIssue;
	readonly retryAfterAt?: number | null;
	readonly activity: IMemberActivity | null;
}

/** 更新重启确认时，一个正在运行、会被中断的成员。 */
export interface IRestartMember {
	readonly memberId: string;
	readonly name: string;
	/** model：请求模型；optimizing：整理上下文；tools：执行工具。 */
	readonly phase: 'model' | 'optimizing' | 'tools';
	readonly waitingApproval: boolean;
	readonly since: number;
}

/** 更新重启确认时，一个正在跑的后台任务。 */
export interface IRestartTask {
	readonly taskId: string;
	readonly memberId: string;
	readonly memberName: string;
	readonly toolName: string;
	readonly startedAt: number;
}

/** 更新重启确认时，一个会被关掉的终端。 */
export interface IRestartTerminal {
	readonly terminalId: string;
	readonly title: string;
	readonly cwd: string;
	readonly controller: 'ai' | 'user';
	readonly createdBy: string | null;
	readonly createdByName: string | null;
	readonly createdAt: number;
}

/** 更新重启确认用的快照：只列会被中断的工作，不带工具输出、终端画面和消息正文。 */
export interface IRestartSnapshot {
	readonly snapshotId: string;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly busy: boolean;
	readonly members: readonly IRestartMember[];
	readonly tasks: readonly IRestartTask[];
	readonly terminals: readonly IRestartTerminal[];
}
