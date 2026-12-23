import { existsSync } from 'node:fs';
import { delimiter } from 'node:path';
import { runtimePath } from '../runtimePaths.ts';

/** 运行时自带的命令行工具目录（内置的 rg 等）；没有这个目录时返回 undefined。 */
export function bundledToolsDir(): string | undefined {
	const dir = runtimePath('bin');
	return existsSync(dir) ? dir : undefined;
}

/**
 * 把目录追加到 PATH 末尾，返回新的环境变量，不改传入的对象。
 * 追加在末尾而不是插到前面：用户系统里已经装了同名命令时优先用系统的，找不到时才落到内置的。
 * Windows 上 PATH 的键名通常是 Path，按不区分大小写找到原来的键名再改。
 */
export function appendToPath<T extends Record<string, string | undefined>>(env: T, dir: string, separator = delimiter): T {
	const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
	const current = env[key] ?? '';
	if (current.split(separator).some(entry => samePath(entry, dir))) return env;
	return { ...env, [key]: current ? `${current}${separator}${dir}` : dir };
}

/** 把运行时自带的工具目录追加到 PATH 末尾；没有内置目录时原样返回。 */
export function withBundledTools<T extends Record<string, string | undefined>>(env: T): T {
	const dir = bundledToolsDir();
	return dir ? appendToPath(env, dir) : env;
}

function samePath(a: string, b: string): boolean {
	return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
