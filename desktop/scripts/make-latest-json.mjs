import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = name => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : undefined;
};

const version = value('version') ?? JSON.parse(readFileSync(join(desktop, '..', 'version.json'), 'utf8')).version;
// 多行的更新说明用 --notes-file 从文件读：npm run 传参数会把换行后的内容丢掉。
const notesFile = value('notes-file');
const notes = notesFile !== undefined
	? readFileSync(resolve(notesFile), 'utf8').replace(/\r\n?/g, '\n').trim()
	: value('notes') ?? `Reman ${version}`;
const base = value('base-url') ?? `https://github.com/dongfangbai-a/Reman/releases/download/v${version}`;
const out = value('out') ?? join(desktop, 'dist', 'latest.json');
const bundle = join(desktop, 'src-tauri', 'target', 'release', 'bundle', 'nsis');

if (!existsSync(bundle)) {
	console.error(`找不到 NSIS 构建目录：${bundle}`);
	process.exit(1);
}
const name = readdirSync(bundle).find(file => file === `Reman_${version}_x64-setup.exe`);
if (!name) {
	console.error(`找不到安装包：${join(bundle, `Reman_${version}_x64-setup.exe`)}`);
	process.exit(1);
}
const signaturePath = join(bundle, `${name}.sig`);
if (!existsSync(signaturePath)) {
	console.error(`找不到更新包签名：${signaturePath}`);
	process.exit(1);
}

const manifest = {
	version,
	notes,
	pub_date: new Date().toISOString(),
	platforms: {
		'windows-x86_64': {
			signature: readFileSync(signaturePath, 'utf8').trim(),
			url: `${base.replace(/\/$/, '')}/${encodeURIComponent(name)}`,
		},
	},
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`已生成 ${out}`);
