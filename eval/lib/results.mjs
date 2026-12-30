import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { check, evalDir, readBatch, readJson } from './evidence.mjs';

const round = (value, digits) => Number(value.toFixed(digits));
const order = { reman: 0, cc: 1, dsh: 2 };

function totalsOf(rows, first) {
	const totals = {};
	for (const r of rows) {
		if (r.retest) continue;
		const t = totals[r.agent] ??= { runs: 0, passed: 0, tests_passed: 0, tests_total: 0, seconds: 0, hit: 0, miss: 0, output: 0, cost: 0 };
		t.runs++;
		t.passed += r.reward;
		t.tests_passed += r.tests_passed ?? 0;
		t.tests_total += r.tests_total ?? 0;
		// 保持首批成绩逐行累加的舍入顺序。缺一场用量时不把部分和当作总量。
		t.seconds = first ? round(t.seconds + r.seconds, 1) : t.seconds + r.seconds;
		for (const k of ['hit', 'miss', 'output', 'cost']) {
			t[k] = t[k] === null || r[k] === null ? null : t[k] + r[k];
		}
		if (first && t.cost !== null) t.cost = round(t.cost, 4);
	}
	if (!first) {
		for (const t of Object.values(totals)) {
			t.seconds = round(t.seconds, 3);
			if (t.cost !== null) t.cost = round(t.cost, 9);
			t.passRate = round(100 * t.passed / t.runs, 1);
			t.minutesPerTask = round(t.seconds / 60 / t.runs, 1);
			t.minutesPerPass = t.passed ? round(t.seconds / 60 / t.passed, 1) : null;
			t.costPerTask = t.cost === null ? null : round(t.cost / t.runs, 3);
			t.costPerPass = t.passed && t.cost !== null ? round(t.cost / t.passed, 3) : null;
		}
	}
	return totals;
}

export function collect(id, options) {
	return summarize(id, readBatch(id, options));
}

export function summarize(id, { batch, rows }) {
	rows = rows.map(({ statuses, ...row }) => row);
	const first = batch.mode === 'first-run';
	check(first || batch.mode === 'repeated', '未知批次统计规则');
	const retests = new Set(batch.retests);
	check(retests.size === (batch.retests?.length ?? 0) && (first || !retests.size), '复测定义重复或不适用');
	check([...retests].every(run => rows.some(r => r.run === run)), '复测不在批次内');
	const groups = Map.groupBy(rows, r => `${r.bench}/${r.agent}/${r.task}`);
	for (const [key, group] of groups) {
		if (first) {
			check(group.filter(r => !retests.has(r.run)).length === 1, `${key}：必须明确唯一首跑`);
		} else {
			check(group.length === batch.attempts && group.every(r => Number.isFinite(r.started)), `${key}：独立试次数量或时间不符`);
			group.sort((a, b) => a.started - b.started);
			group.forEach((r, i) => {
				check(!i || r.started !== group[i - 1].started, `${key}：无法区分轮次`);
				r.attempt = i + 1;
			});
		}
	}
	const prices = batch.pricePerMillion;
	// 清单顺序固定。逐场绑定试次、来源、数量和价格，防止微调、对调后仍通过舍入值核验。
	const rates = [prices?.currency, prices?.hit, prices?.miss, prices?.output];
	const usageDigest = batch.usageSha256 && createHash('sha256').update(JSON.stringify([rates, rows.map(r =>
		[r.evidence, r.usageSource, r.completed ?? null, r.unreported ?? null, r.hit, r.miss, r.output])])).digest('hex');
	const priced = prices?.currency && ['hit', 'miss', 'output'].every(k => Number.isFinite(prices[k]) && prices[k] >= 0);
	for (const row of rows) {
		row.extra = batch.extraTasks?.includes(row.task) ?? false;
		row.retest = first && retests.has(row.run);
		const { hit, miss, output } = row;
		const complete = [hit, miss, output].every(Number.isFinite);
		row.cost = complete && priced ? round(hit / 1e6 * prices.hit + miss / 1e6 * prices.miss + output / 1e6 * prices.output, first ? 4 : 9) : null;
		row.hitRate = hit !== null && miss !== null && hit + miss > 0 ? round(hit / (hit + miss) * 100, 2) : null;
		row.minutes = round(row.seconds / 60, 1);
		delete row.run;
		delete row.started;
	}
	rows.sort((a, b) => a.bench.localeCompare(b.bench) || a.task.localeCompare(b.task) || order[a.agent] - order[b.agent]
		|| Number(a.retest) - Number(b.retest) || (a.attempt ?? 0) - (b.attempt ?? 0) || a.evidence.localeCompare(b.evidence));
	const generatedAt = new Date().toISOString();
	const files = new Map();
	for (const bench of ['', ...Object.keys(batch.counts)]) {
		const list = bench ? rows.filter(r => r.bench.toLowerCase() === bench) : rows;
		files.set(bench ? `${bench}/results.json` : 'results.json', {
			batch: id, currency: prices?.currency ?? null, pricePerMillion: prices ?? null, generatedAt,
			unreportedRequests: list.reduce((n, r) => n + (r.unreported ?? 0), 0), rows: list, totals: totalsOf(list, first),
		});
	}
	return { batch, files, rows, usageDigest };
}

function verifyFrontier(rows, report, checkUsage) {
	const expected = new Map(rows.map(r => [`${r.task}/${r.attempt}`, r]));
	for (const line of report.split('\n')) {
		if (!line.startsWith('| `')) continue;
		const [, name, attempt, score, , time, input, cached, output] = line.split('|').map(cell => cell.trim());
		if (!/^\d+$/.test(attempt)) continue;
		const key = `${name.replaceAll('`', '')}/${attempt}`;
		const row = expected.get(key);
		const duration = /^(?:(\d+) 小时 )?(?:(\d+) 分 )?(\d+) 秒$/.exec(time);
		check(row && duration && /^([01])\.00$/.test(score.replaceAll('*', '')), `报告中试次重复或格式不符：${key}`);
		const seconds = Number(duration[1] ?? 0) * 3600 + Number(duration[2] ?? 0) * 60 + Number(duration[3]);
		check(Number(score.replaceAll('*', '')) === row.reward && Math.abs(seconds - row.seconds) <= 1, `判分或用时不符：${key}`);
		if (checkUsage) {
			// 报告以 0.01m / 0.1k 为最小单位，允许半个显示单位的舍入差。
			const millions = (text, n) => /^\d+\.\d{2}m$/.test(text) && Math.abs(Math.round(parseFloat(text) * 1e6) - n) <= 5000;
			check([row.hit, row.miss, row.output].every(Number.isSafeInteger) && millions(input, row.hit + row.miss) && millions(cached, row.hit)
				&& /^\d+\.\dk$/.test(output) && Math.abs(Math.round(parseFloat(output) * 1000) - row.output) <= 50, `报告用量不符：${key}`);
		}
		expected.delete(key);
	}
	check(expected.size === 0, `报告缺少 ${expected.size} 条试次`);
}

function verifyMetrics(result, base) {
	const t = result.totals.reman;
	check(result.currency === 'USD' && t?.costPerPass != null && Object.keys(result.totals).length === 1, 'FrontierHarness 用量或价格不完整');
	const expected = [
		['通过率', `${t.passRate.toFixed(1)}%（${t.passed} / ${t.runs}）`],
		['平均每次任务花费', `$${t.costPerTask.toFixed(3)}`], ['平均每次任务用时', `${t.minutesPerTask.toFixed(1)} 分`],
		['每次通过花费', `$${t.costPerPass.toFixed(3)}`], ['每次通过用时', `${t.minutesPerPass.toFixed(1)} 分`],
	];
	const lines = readFileSync(join(base, '..', 'BENCHMARKS.md'), 'utf8').split('\n');
	for (const [label, value] of expected) {
		const matches = lines.filter(line => line.startsWith(`| ${label} |`));
		check(matches.length === 1 && matches[0].split('|')[2].replaceAll('*', '').trim() === value, `BENCHMARKS.md：${label}不符，应为 ${value}`);
	}
}

export function verify({ batch, files, rows, usageDigest }, base = evalDir) {
	check(!batch.timeoutUsage || batch.usageSha256, '缺少补录批次的用量基准');
	if (batch.usageSha256) check(usageDigest === batch.usageSha256, '试次、用量来源、请求数、Token 或单价与批次基准不符');
	if (batch.mode === 'repeated') {
		verifyFrontier(rows, readFileSync(join(base, batch.report), 'utf8'), batch.usageSha256);
		if (!batch.usageSha256) return '已核对每题轮次、判分和执行时长（不含费用与用量）';
		verifyMetrics(files.get('results.json'), base);
		return '已逐场核对轮次、判分、时长及用量，并复核单价和 BENCHMARKS.md 的五项指标';
	}
	for (const [name, result] of files) {
		const expected = readJson(join(base, name));
		check(expected.rows.length === result.rows.length, `${name}：条数不符`);
		for (const [i, row] of expected.rows.entries()) {
			// 旧三份正式 JSON 没有来源列，按其原始记录类型补出，不能认作数据库补录。
			row.usageSource ??= row.bench === 'Terminal-Bench' ? 'agent_result' : 'run.usage';
			row.evidence = row.evidence.replaceAll('\\', '/');
			check(isDeepStrictEqual(result.rows[i], row), `${name}：第 ${i + 1} 行不符（${row.task} / ${row.agent}）`);
		}
		check(isDeepStrictEqual(result.totals, expected.totals), `${name}：汇总不符`);
	}
	return '已逐行核对正式总表、分表及其汇总';
}
