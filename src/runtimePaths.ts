import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 运行时根目录：直接跑源码时是仓库根，打包后的桌面运行时是安装目录下的 runtime。
 * 打包后的入口在 runtime/src/main.bundle.mjs，`..` 指向 runtime；环境变量优先。
 */
export const RUNTIME_ROOT = process.env['REMAN_RUNTIME_ROOT']
	? resolve(process.env['REMAN_RUNTIME_ROOT'])
	: fileURLToPath(new URL('..', import.meta.url));

/** 拼出运行时自带文件（技能、内置工具、沙箱脚本等）的路径。 */
export function runtimePath(...parts: string[]): string {
	return join(RUNTIME_ROOT, ...parts);
}
