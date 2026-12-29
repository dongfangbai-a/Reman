import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildRuntimeBundle } from './bundle-runtime.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(desktop, '..');
const stage = process.argv[2] ? resolve(process.argv[2]) : join(desktop, 'src-tauri', 'runtime');

if (process.platform !== 'win32' || process.arch !== 'x64') {
	console.error(`桌面发行包目前只支持 Windows x64，当前是 ${process.platform}/${process.arch}`);
	process.exit(1);
}
if (!existsSync(join(repo, 'web', 'dist', 'index.html'))) {
	console.error('缺少 web/dist，请先运行 npm run web:build');
	process.exit(1);
}

if (process.argv[2] && existsSync(stage)) {
	console.error(`指定的组装目录已存在：${stage}`);
	process.exit(1);
}
if (!process.argv[2]) rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

const copy = (from, to = from, filter) => {
	cpSync(join(repo, from), join(stage, to), { recursive: true, filter });
};

copy('src', 'src', source => !/\.test\.(ts|tsx)$/.test(source));
// PATH 只暴露独立的 remrt 启动器，不把内置 Node 或整个运行时资源目录加入 PATH。
const cli = join(stage, 'cli');
mkdirSync(cli, { recursive: true });
// 静态链接 MSVC 运行库，干净的 Windows 无需预装 VC++ Redistributable。
// MSVC 仍可能生成 PDB；在组装目录外编译，只复制 exe。
const cliBuild = mkdtempSync(join(tmpdir(), 'reman-cli-'));
try {
	const executable = join(cliBuild, 'remrt.exe');
	const builtCli = spawnSync('rustc', ['--edition=2021', '-C', 'opt-level=2', '-C', 'target-feature=+crt-static',
		'-C', 'debuginfo=0', '-C', 'strip=symbols',
		join(desktop, 'src-tauri', 'windows', 'remrt.rs'), '-o', executable], { stdio: 'inherit' });
	if (builtCli.error || builtCli.status !== 0) throw new Error(`编译 remrt 失败：${builtCli.error?.message ?? `退出码 ${builtCli.status}`}`);
	cpSync(executable, join(cli, 'remrt.exe'));
} finally {
	rmSync(cliBuild, { recursive: true, force: true });
}
copy('skills');
copy('custom-tools');
copy('vendor', 'vendor', source => !source.endsWith(`${sep}vendor${sep}ripgrep${sep}rg.exe`));
// 内置的 rg 放到运行时资源的 bin，运行时把它接在 PATH 末尾（见 src/shells/bundledTools.ts）。
copy('vendor/ripgrep/rg.exe', 'bin/rg.exe');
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
