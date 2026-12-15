/**
 * 缓存过期前整理的设置：成员停止运行满 idleMinutes 分钟、下一次请求的输入到了 tokens 时，趁上游的缓存还没过期整理一次。
 * 单独放一个文件：网页端也要用这里的默认值和上限，这个文件不能带 Node 的模块。
 */
export interface IIdleCompaction {
	readonly enabled: boolean;
	/** 下一次请求的输入到了多少 token 才整理。 */
	readonly tokens: number;
	/** 停止运行满多少分钟才整理（从最后一次运行结束起算）。 */
	readonly idleMinutes: number;
}

/** 默认设置：不开，20 万 token，停止运行 55 分钟。 */
export const DEFAULT_IDLE_COMPACTION: IIdleCompaction = { enabled: false, tokens: 200_000, idleMinutes: 55 };
/**
 * 阈值和空闲时间能设的范围，都只能是整数：阈值 8 万到 100 万 token，空闲时间 3 分钟到 24 小时。
 * 阈值太小就没有可整理的内容（最近的内容不能动），太大则永远达不到；空闲时间太短没有意义，太长缓存早过期了。
 */
export const MIN_IDLE_COMPACTION_TOKENS = 80_000;
export const MAX_IDLE_COMPACTION_TOKENS = 1_000_000;
export const MIN_IDLE_COMPACTION_MINUTES = 3;
export const MAX_IDLE_COMPACTION_MINUTES = 24 * 60;
