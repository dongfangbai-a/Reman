/** 每个运行时各自保存，重启后重新从启动选项初始化。 */
export interface IUnattended {
	readonly enabled: boolean;
	readonly version: string;
}

/** 新接管请求直接返回，已经挂起的通过终端事件通知。两者都不是用户本人做的决定。 */
export const UNATTENDED_TAKEOVER = 'The user is currently unavailable to take over the terminal. Your takeover request was automatically declined in unattended mode. Continue other work if possible, or report the blocker.';
