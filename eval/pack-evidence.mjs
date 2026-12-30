// 不扫描全盘，不复制原始证据。默认只读，导出和恢复均要求全新目录。
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { check, readBatch } from './lib/evidence.mjs';
import { buildPackage, inspectPackage } from './lib/public-evidence.mjs';

const help = `node eval/pack-evidence.mjs --batch <批次> [--evidence <证据根目录>] [--dry-run | --out <全新目录>]
node eval/pack-evidence.mjs --batch <批次> --check <包目录> [--restore <全新目录>]`;

function newDirectory(name) {
	const dir = resolve(name);
	mkdirSync(dir);
	return dir;
}

const manifestText = manifest => JSON.stringify(manifest, null, '\t') + '\n';

function inspect(dir, id) {
	const name = `${id}-scores.json.gz`;
	check(isDeepStrictEqual(readdirSync(dir).sort(), [name, 'manifest.json'].sort()), '包目录只能包含核验包及其清单');
	for (const file of [name, 'manifest.json']) {
		const info = lstatSync(join(dir, file));
		check(info.isFile() && info.size <= 16 * 1024 * 1024, '归档必须是普通文件且不超过 16 MiB');
	}
	const checked = inspectPackage(id, readFileSync(join(dir, name)));
	check(manifestText(checked.manifest) === readFileSync(join(dir, 'manifest.json'), 'utf8'), '包内记录或 SHA-256 与独立清单不符');
	return checked;
}

function main() {
	const { values: args } = parseArgs({ options: {
		batch: { type: 'string' }, evidence: { type: 'string' }, out: { type: 'string' },
		'dry-run': { type: 'boolean' }, check: { type: 'string' }, restore: { type: 'string' }, help: { type: 'boolean' },
	} });
	if (args.help) return console.log(help);
	const id = args.batch;
	check(id && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) && !Object.values(args).includes(''), help);
	if (args.check) {
		check(!args.out && !args.evidence && !args['dry-run'], help);
		const { manifest, files } = inspect(args.check, id);
		console.log(`已核对 ${id} 的 ${manifest.runs.length} 场、批次报告和包清单，SHA-256 ${manifest.sha256}`);
		if (args.restore) {
			const root = newDirectory(args.restore);
			for (const [name, value] of files) {
				const path = join(root, name);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx' });
			}
			console.log(`已恢复 ${files.size} 份最小核验记录至 ${join(root, 'eval', 'evidence')}，不包含原始现场。`);
		}
		return;
	}
	check(!args.restore && !(args.out && args['dry-run']), help);
	const { bytes, manifest } = buildPackage(id, readBatch(id, { evidence: args.evidence }));
	console.log(`${manifest.name}：${manifest.runs.length} 场，${manifest.size} 字节，${manifest.missingUsage} 场缺用量字段，${manifest.supplemented} 场补录（${manifest.unreportedRequests} 条请求无回报），SHA-256 ${manifest.sha256}`);
	if (!args.out) return console.log('只读预演，未保存文件。');
	const dir = newDirectory(args.out);
	writeFileSync(join(dir, manifest.name), bytes, { flag: 'wx' });
	writeFileSync(join(dir, 'manifest.json'), manifestText(manifest), { flag: 'wx' });
	inspect(dir, id);
	console.log(`已保存并复核 ${dir}，未改写历史发布索引。`);
}

try {
	main();
} catch (error) {
	console.error(error instanceof SyntaxError ? '清单 JSON 无效' : error.message);
	process.exitCode = 1;
}
