// 默认只读。只有 --out 明确指定全新目录时才导出，不写回正式成绩。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { check } from './lib/evidence.mjs';
import { collect, verify } from './lib/results.mjs';

const usage = 'node eval/collect-results.mjs --batch <批次> [--evidence <证据根目录>] [--verify | --out <全新目录>]';

function main() {
	const { values } = parseArgs({ options: {
		batch: { type: 'string' }, evidence: { type: 'string' }, verify: { type: 'boolean' },
		out: { type: 'string' }, help: { type: 'boolean' },
	} });
	if (values.help) return console.log(usage);
	check(values.batch, usage);
	check(!(values.verify && values.out !== undefined), '--verify 只读，不能同时指定 --out');
	check(values.evidence !== '' && values.out !== '', '目录不能为空');
	const result = collect(values.batch, { evidence: values.evidence });
	const { rows, files } = result;
	const { totals, currency, pricePerMillion, unreportedRequests } = files.get('results.json');
	console.log(`${values.batch}：${rows.length} 场，复测 ${rows.filter(r => r.retest).length} 场，计价币种 ${currency ?? '未知'}`);
	if (pricePerMillion) console.log(`每百万 Token（命中 / 未命中 / 输出）：${pricePerMillion.hit} / ${pricePerMillion.miss} / ${pricePerMillion.output}`);
	console.log('用量来源（场）：', Object.fromEntries([...Map.groupBy(rows, r => r.usageSource)].map(([name, list]) => [name, list.length])));
	if (unreportedRequests) console.log(`超时补录中有 ${unreportedRequests} 条在途请求无用量回报；费用只按已有记录折算，不代表最终账单。`);
	console.table(totals);
	const incomplete = rows.filter(r => r.hit === null || r.miss === null || r.output === null).length;
	if (incomplete) console.log(`${incomplete} 场用量不完整，受影响的用量和费用合计为 null，不能视为零。`);
	if (values.verify) console.log(verify(result));
	if (values.out) {
		const dir = resolve(values.out);
		mkdirSync(dir); // 已有目录（包括符号链接）一律拒绝，不创建上级目录。
		for (const [name, data] of files) {
			const path = join(dir, name);
			if (dirname(path) !== dir) mkdirSync(dirname(path));
			writeFileSync(path, JSON.stringify(data, null, '\t') + '\n', { flag: 'wx' });
		}
		console.log(`已导出 ${files.size} 份结果到 ${dir}`);
	}
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
