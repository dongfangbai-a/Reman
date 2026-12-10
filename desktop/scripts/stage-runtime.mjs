import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildRuntimeBundle } from './bundle-runtime.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(desktop, '..');
const stage = join(desktop, 'src-tauri', 'runtime');

if (process.platform !== 'win32' || process.arch !== 'x64') {
	console.error(`桌面发行包目前只支持 Windows x64，当前是 ${process.platform}/${process.arch}`);
	process.exit(1);
}
if (!existsSync(join(repo, 'web', 'dist', 'index.html'))) {
	console.error('缺少 web/dist，请先运行 npm run web:build');
	process.exit(1);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

const copy = (from, to = from, filter) => {
	cpSync(join(repo, from), join(stage, to), { recursive: true, filter });
};

copy('src', 'src', source => !/\.test\.(ts|tsx)$/.test(source));
copy('skills');
copy('custom-tools');
copy('vendor');
copy('web/dist', 'web/dist');
for (const name of ['package.json', 'package-lock.json', 'README.md', 'CONFIG.md', 'API.md', 'LICENSE', 'THIRD_PARTY.md', 'SECURITY.md']) {
	const path = join(repo, name);
	if (existsSync(path) && statSync(path).isFile()) cpSync(path, join(stage, name));
}

await buildRuntimeBundle(join(stage, 'src', 'main.bundle.mjs'));

const npmArgs = ['ci', '--omit=dev', '--no-audit', '--no-fund'];
const npmCli = process.env.npm_execpath;
const installed = npmCli
	? spawnSync(process.execPath, [npmCli, ...npmArgs], { cwd: stage, stdio: 'inherit' })
	: spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, {
		cwd: stage,
		stdio: 'inherit',
		shell: true,
	});
if (installed.error || installed.status !== 0) {
	console.error(`安装运行时生产依赖失败：${installed.error?.message ?? `退出码 ${installed.status}`}`);
	process.exit(installed.status ?? 1);
}

const node = process.execPath;
if (!node.toLowerCase().endsWith('node.exe')) {
	console.error(`找不到 Windows 的 node.exe：${node}`);
	process.exit(1);
}
cpSync(node, join(stage, 'node.exe'));

console.log(`运行时已组装到 ${stage}`);
