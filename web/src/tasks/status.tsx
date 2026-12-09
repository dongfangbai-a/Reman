import { Ban, Check, LoaderCircle, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ITask } from '../api/types.ts';

/** 工作台和时间线共用的任务状态文字。 */
export const TASK_STATUS_LABELS: Record<ITask['status'], string> = {
	running: '运行中',
	completed: '已完成',
	failed: '出错',
	cancelled: '已取消',
	interrupted: '已中断',
};

/**
 * 任务状态图标：运行中转圈，出错用警告，其余用结束状态的图标。
 * decorative 用在旁边已经有状态文字的地方（时间线），避免读屏把状态念两遍；工作台只有图标，保留 aria-label。
 */
export function TaskStatusIcon({ status, decorative = false }: { status: ITask['status']; decorative?: boolean }) {
	const label = decorative ? undefined : TASK_STATUS_LABELS[status];
	const hidden = decorative || undefined;
	switch (status) {
		case 'running':
			return <LoaderCircle size={12} className="shrink-0 animate-spin text-accent" aria-label={label} aria-hidden={hidden} />;
		case 'failed':
			return <TriangleAlert size={12} className="shrink-0 text-danger" aria-label={label} aria-hidden={hidden} />;
		case 'completed':
			return <Check size={12} className="shrink-0 text-fg-3" aria-label={label} aria-hidden={hidden} />;
		default:
			return <Ban size={12} className="shrink-0 text-fg-3" aria-label={label} aria-hidden={hidden} />;
	}
}

/** 时间线上工具调用右侧的状态：不只是「转为后台」，还要按任务现在的状态变化。 */
export function taskStatusMeta(status: ITask['status']): { label: string; icon: ReactNode; className: string } {
	return {
		label: `后台${TASK_STATUS_LABELS[status]}`,
		icon: <TaskStatusIcon status={status} decorative />,
		className: status === 'running' ? 'text-accent' : status === 'failed' ? 'text-danger' : status === 'completed' ? 'text-fg-2' : 'text-fg-3',
	};
}
