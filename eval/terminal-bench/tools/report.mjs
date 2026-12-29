// 只看已登记批次的 TB 明细。与收集器共用证据来源、复测名单和价格，不扫描活动目录。
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { batchDefinition, check, evalDir, readJson } from '../../lib/evidence.mjs';
import { collect } from '../../lib/results.mjs';

function main() {
	const { values } = parseArgs({ options: { batch: { type: 'string' }, evidence: { type: 'string' }, saved: { type: 'boolean' } } });
	check(values.batch && values.evidence !== '' && !(values.saved && values.evidence), 'report.mjs --batch <批次> [--evidence <证据根目录> | --saved]');
	if (values.saved) {
		check(values.batch === '2026-11', '只有 2026-11 有已登记的 TB 分表');
		const { batch } = batchDefinition(values.batch);
		console.log(`2026-11 Terminal-Bench 首跑；已保存汇总，费用单位 ${batch.pricePerMillion.currency}`);
		console.table(readJson(join(evalDir, 'terminal-bench/results.json')).totals);
		return;
	}
	const tb = collect(values.batch, values).files.get('terminal-bench/results.json');
	check(tb, '该批次没有 Terminal-Bench 记录');
	const { rows, totals, currency, pricePerMillion: p, unreportedRequests } = tb;
	console.log(`${values.batch} Terminal-Bench；每百万 Token（命中 / 未命中 / 输出）：${p ? `${currency} ${p.hit} / ${p.miss} / ${p.output}` : '未知'}`);
	console.table(rows.map(r => ({
		task: r.task, agent: r.agent, attempt: r.attempt ?? (r.retest ? '复测' : '首跑'), reward: r.reward, seconds: r.seconds,
		hit: r.hit, miss: r.miss, output: r.output, cost: r.cost, hitRate: r.hitRate === null ? null : `${r.hitRate}%`, source: r.usageSource,
	})));
	console.log('按 agent 汇总（不计复测；独立轮次都计入）：');
	console.table(totals);
	if (unreportedRequests) console.log(`补录中 ${unreportedRequests} 条在途请求无用量回报，费用仅按已记录用量折算。`);
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
