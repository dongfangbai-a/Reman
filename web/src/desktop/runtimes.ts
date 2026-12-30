import { invoke } from '@tauri-apps/api/core';

export type RuntimeStatus = 'stopped' | 'stopping' | 'starting' | 'running' | 'failed';

/** 桌面壳管理的一个运行时实例，对应 Rust 里的 RuntimeView。 */
export interface IRuntimeInstance {
	readonly id: string;
	readonly name: string;
	readonly dataDir: string;
	/** 配置的固定端口；null 表示自动。 */
	readonly port: number | null;
	readonly isDefault: boolean;
	readonly active: boolean;
	readonly status: RuntimeStatus;
	/** 运行中实际用的端口。 */
	readonly runtimePort: number | null;
	readonly pid: number | null;
	readonly error: string | null;
}

export interface IRuntimeInput {
	readonly name: string;
	readonly dataDir: string;
	readonly port: number | null;
}

/** 同时运行的实例上限（含默认运行时），和 Rust 里的 MAX_RUNNING_RUNTIMES 保持一致。 */
export const MAX_RUNNING_RUNTIMES = 5;

/** 运行中 + 正在启动的都算占用一个名额。 */
export function runningCount(instances: readonly IRuntimeInstance[]): number {
	return instances.filter(instance => instance.status === 'running' || instance.status === 'starting' || instance.status === 'stopping').length;
}

/** 能不能再启动这个实例：它自己没在运行或启动中，且总运行数没到上限。 */
export function canStartInstance(instances: readonly IRuntimeInstance[], id: string): boolean {
	const target = instances.find(instance => instance.id === id);
	if (!target || target.status === 'running' || target.status === 'starting' || target.status === 'stopping') return false;
	return runningCount(instances) < MAX_RUNNING_RUNTIMES;
}

export function statusLabel(status: RuntimeStatus): string {
	switch (status) {
		case 'running': return '运行中';
		case 'starting': return '启动中';
		case 'stopping': return '停止中';
		case 'failed': return '启动失败';
		default: return '未启动';
	}
}

/** 端口说明：固定端口写「端口 6100（固定）」，自动端口在运行时写实际端口。 */
export function portLabel(instance: IRuntimeInstance): string {
	if (instance.port !== null) return `端口 ${instance.runtimePort ?? instance.port}（固定）`;
	return instance.runtimePort !== null ? `端口自动 · 当前 ${instance.runtimePort}` : '端口自动';
}

/**
 * 运行时管理卡片上显示的数据目录：「…\」加最后两段，通常不带用户名，也看不到整条目录结构。
 * 固定取最后两段：自定义目录的末两段本身就是用户名时（如 F:\liujia\Reman）仍会显示。
 * 完整路径由复制按钮和悬停提示给出。盘符不算一段。
 */
export function shortDataDir(path: string, keep = 2): string {
	const segments = path.split(/[\\/]+/).filter(part => part !== '' && !/^[A-Za-z]:$/.test(part));
	if (segments.length === 0) return path;
	return `…\\${segments.slice(-Math.max(1, keep)).join('\\')}`;
}

/** 只有停止或失败的自定义实例可以编辑。 */
export function canEditInstance(instance: IRuntimeInstance): boolean {
	return !instance.isDefault && (instance.status === 'stopped' || instance.status === 'failed');
}

/** 默认实例和当前正在使用的实例不能删除；正在启动时也不行。 */
export function canRemoveInstance(instance: IRuntimeInstance): boolean {
	return !instance.isDefault && !instance.active && instance.status !== 'starting' && instance.status !== 'stopping';
}

/** 从运行时页返回的目标：只有从站内其他路径进来时才回到原路径，否则回首页。 */
export function runtimeReturnPath(state: unknown): string {
	const from = typeof state === 'object' && state !== null ? (state as { from?: unknown }).from : undefined;
	if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//')) return '/';
	if (from === '/runtimes' || from.startsWith('/runtimes?') || from.startsWith('/runtimes#') || from.startsWith('/runtimes/')) return '/';
	return from;
}

export function listRuntimes(): Promise<IRuntimeInstance[]> {
	return invoke<IRuntimeInstance[]>('list_runtimes');
}

export function addRuntime(input: IRuntimeInput): Promise<IRuntimeInstance> {
	return invoke<IRuntimeInstance>('add_runtime', { input });
}

export function updateRuntime(id: string, input: IRuntimeInput): Promise<IRuntimeInstance> {
	return invoke<IRuntimeInstance>('update_runtime', { id, input });
}

export function removeRuntime(id: string): Promise<void> {
	return invoke<void>('remove_runtime', { id });
}

export function startRuntime(id: string): Promise<IRuntimeInstance> {
	return invoke<IRuntimeInstance>('start_runtime', { id });
}

export function stopRuntime(id: string): Promise<IRuntimeInstance> {
	return invoke<IRuntimeInstance>('stop_runtime', { id });
}

export function switchRuntime(id: string): Promise<void> {
	return invoke<void>('switch_runtime', { id });
}

export function startAndSwitchRuntime(id: string): Promise<void> {
	return invoke<void>('start_and_switch_runtime', { id });
}

export function openRuntimeInBrowser(id: string): Promise<void> {
	return invoke<void>('open_runtime_in_browser', { id });
}
