import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { temporaryDirectory } from '../testing.ts';
import { appendToPath, withBundledTools } from './bundledTools.ts';

test('追加到 PATH 末尾：系统里已有的同名命令优先', () => {
	const env = appendToPath({ PATH: '/usr/bin:/bin' }, '/opt/reman/bin', ':');
	assert.equal(env.PATH, '/usr/bin:/bin:/opt/reman/bin');
});

test('Windows 上按原来的键名 Path 改，不新增 PATH', () => {
	const env = appendToPath({ Path: 'C:\\Windows;C:\\Tools' }, 'C:\\reman\\bin', ';');
	assert.deepEqual(Object.keys(env), ['Path']);
	assert.equal(env.Path, 'C:\\Windows;C:\\Tools;C:\\reman\\bin');
});

test('已经在 PATH 里时不重复追加', () => {
	const env = { PATH: '/usr/bin:/opt/reman/bin' };
	assert.equal(appendToPath(env, '/opt/reman/bin', ':'), env);
});

test('没有 PATH 时只放这个目录', () => {
	const env: Record<string, string> = {};
	assert.equal(appendToPath(env, '/opt/reman/bin', ':').PATH, '/opt/reman/bin');
});

// 运行时根目录在模块加载时读 REMAN_RUNTIME_ROOT，所以在子进程里换根目录，不依赖仓库里有没有 bin。
function bundledToolsIn(runtimeRoot: string): { dir: string | null; env: Record<string, string> } {
	const moduleUrl = new URL('./bundledTools.ts', import.meta.url).href;
	const script = `import { bundledToolsDir, withBundledTools } from ${JSON.stringify(moduleUrl)};
console.log(JSON.stringify({ dir: bundledToolsDir() ?? null, env: withBundledTools({ PATH: '/usr/bin' }) }));`;
	const output = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], {
		env: { ...process.env, REMAN_RUNTIME_ROOT: runtimeRoot },
		encoding: 'utf8',
	});
	return JSON.parse(output.trim().split('\n').pop()!);
}

test('没有内置工具目录时原样返回', t => {
	const root = temporaryDirectory(t);
	assert.deepEqual(bundledToolsIn(root), { dir: null, env: { PATH: '/usr/bin' } });
});

test('有内置工具目录时追加到 PATH 末尾', t => {
	const root = temporaryDirectory(t);
	const bin = join(root, 'bin');
	mkdirSync(bin);
	assert.deepEqual(bundledToolsIn(root), { dir: bin, env: { PATH: `/usr/bin${delimiter}${bin}` } });
});
