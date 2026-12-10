/**
 * 产品版本从根目录的 version.json 来；只同步 Tauri 的 tauri.conf.json。
 *
 * web/、desktop/ 和 Cargo 的 package 版本是各自模块的版本，不跟产品版本走。
 * npm run version:sync 写入，npm run version:check 只检查（CI、构建前用）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = process.argv.includes('--check');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const product = JSON.parse(readFileSync(join(root, 'version.json'), 'utf8'));
const version = product.version;
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
	console.error(`version.json 的版本格式不对：${version}`);
	process.exit(1);
}

const path = join(root, 'desktop', 'src-tauri', 'tauri.conf.json');
const before = readFileSync(path, 'utf8');
const match = /^(\s*"version"\s*:\s*")[^"]*(")/m.exec(before);
if (!match) {
	console.error(`找不到 ${path} 的 version`);
	process.exit(1);
}
const after = before.slice(0, match.index) + match[1] + version + match[2] + before.slice(match.index + match[0].length);

if (after === before) {
	if (check) console.log(`产品版本一致：${version}`);
} else if (check) {
	console.error(`产品版本不一致：${path} 应为 ${version}`);
	console.error('运行 npm run version:sync 同步。');
	process.exit(1);
} else {
	writeFileSync(path, after);
	console.log(`已把产品版本 ${version} 写入 ${path}`);
}
