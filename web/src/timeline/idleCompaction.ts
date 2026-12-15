import type { IIdleCompactionStatus } from '../api/types.ts';

export interface IIdleDescription {
	/** 胶囊上的短标签。 */
	readonly label: string;
	/** off 是没启用时的弱化样式，warn 是状态读不到。 */
	readonly tone: 'off' | 'on' | 'warn';
}

const DEFAULT: IIdleDescription = { label: '过期前整理', tone: 'on' };

/**
 * 倒计时怎么写：不足 1 小时写「55分钟」，否则写「1时55分」。
 * 向上取整到分钟，最少 1 分钟：到点后要等下一次每分钟的检查才出结果。
 */
export function countdownText(ms: number): string {
	const minutes = Math.max(1, Math.ceil(ms / 60_000));
	return minutes < 60 ? `${minutes}分钟` : `${Math.floor(minutes / 60)}时${minutes % 60}分`;
}

/**
 * 胶囊上显示什么。只有这几种：没启用时是「过期前整理」（弱化）；启用后默认也是「过期前整理」，
 * 正在整理是「整理中」，整理成功是「已整理」，成员停止运行后是倒计时。
 * 成员在运行、还没运行过、到点时条件不够而没整理、出错或被停止，都显示默认文字；暂停时照常倒计时。
 */
export function describeIdleCompaction(status: IIdleCompactionStatus, now: number): IIdleDescription {
	if (!status.enabled) return { label: '过期前整理', tone: 'off' };
	if (status.chance) {
		// 运行中：还没开始计时。
		if (status.idleSince === null) return DEFAULT;
		return { label: countdownText(status.idleMinutes * 60_000 - (now - status.idleSince)), tone: 'on' };
	}
	if (status.outcome?.kind === 'compacted') {
		if (status.outcome.status === null) return { label: '整理中', tone: 'on' };
		if (status.outcome.status === 'completed') return { label: '已整理', tone: 'on' };
	}
	return DEFAULT;
}
