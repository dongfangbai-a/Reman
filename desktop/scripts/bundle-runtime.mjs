import { build } from 'esbuild';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(desktop, '..');

/**
 * 把运行时源码打成一个入口，减少启动时要加载的本地模块数量。
 * node_modules 里的包保持外置：原生模块、可选依赖和动态导入仍按原来的方式解析。
 */
export async function buildRuntimeBundle(outfile = join(desktop, 'src-tauri', 'runtime', 'src', 'main.bundle.mjs')) {
	await build({
		entryPoints: [join(repo, 'src', 'main.ts')],
		outfile,
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'node24',
		packages: 'external',
		sourcemap: false,
		minify: false,
		logLevel: 'info',
	});
	return outfile;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const outfile = await buildRuntimeBundle(process.argv[2]);
	console.log(`运行时入口已打包：${outfile}`);
}
