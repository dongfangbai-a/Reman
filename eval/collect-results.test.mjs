import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { evalDir, readJson } from './lib/evidence.mjs';
import { collect, verify } from './lib/results.mjs';

const tb = 'terminal-bench';
const pb = 'programbench';
const prices = { currency: 'CNY', hit: 0.02, miss: 1, output: 4 };

function put(path, value) {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

function fixture(t) {
	const base = mkdtempSync(join(evalDir, '.test-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const evidence = join(base, 'evidence');
	const batch = { mode: 'first-run', counts: { [tb]: 1 }, source: tb, model: 'demo', pricePerMillion: prices };
	function setup(runs = ['reman-a']) {
		put(join(base, 'batches.json'), { sample: batch });
		put(join(base, 'evidence-batches.json'), { batches: [{ batch: 'sample', runs }] });
	}
	function trial(run = 'reman-a', opts = {}, root = evidence) {
		const trial_name = `task__${run}`;
		put(join(root, tb, run, trial_name, 'result.json'), {
			trial_name, task_name: 'terminal-bench/task', source: tb,
			agent_info: { name: 'reman-runtime' }, config: { agent: { model_name: 'provider/demo' } },
			agent_execution: { started_at: '2026-11-01T01:00:00Z', finished_at: '2026-11-01T01:01:00Z' },
			verifier_result: { rewards: { reward: 1 } },
			agent_result: { n_input_tokens: 1_000_000, n_cache_tokens: 500_000, n_output_tokens: 10_000 }, ...opts,
		});
	}
	setup();
	return { base, evidence, batch, setup, trial, read: () => collect('sample', { base }) };
}

test('按清单从归档定位；忽略旁支、拒绝歧义，显式根目录不回退', t => {
	const { base, evidence, trial, read } = fixture(t);
	const archive = join(evidence, 'archive', 'older');
	trial('reman-a', {}, archive);
	trial('reman-other', { verifier_result: null });
	assert.equal(read().rows.length, 1);
	assert.throws(() => collect('sample', { base, evidence }), /0 份证据/);
	trial();
	assert.throws(read, /2 份证据/);
	assert.equal(collect('sample', { base, evidence: archive }).rows[0].cost, 0.55);
});

test('清单拒绝重复、路径穿越、未知批次及数量偏差', t => {
	const { base, setup, trial, read } = fixture(t);
	assert.throws(() => collect('unknown', { base }), /未知批次/);
	setup(['reman-a', 'reman-a']);
	assert.throws(read, /重复/);
	setup(['../other']);
	assert.throws(read, /非法运行目录/);
	trial();
	trial('reman-b');
	setup(['reman-a', 'reman-b']);
	assert.throws(read, /数量/);
});

test('首跑按显式复测表决定；核验接受旧分隔符、拒绝漂移', t => {
	const { base, batch, setup, trial, read } = fixture(t);
	batch.counts[tb] = 2;
	trial('reman-a', { verifier_result: { rewards: { reward: 0 } } });
	trial('reman-b');
	setup(['reman-a', 'reman-b']);
	assert.throws(read, /唯一首跑/);
	batch.retests = ['reman-a'];
	setup(['reman-a', 'reman-b']);
	const result = read();
	assert.equal(result.files.get('results.json').totals.reman.passed, 1);
	for (const [name, data] of result.files) {
		const copy = structuredClone(data);
		for (const row of copy.rows) row.evidence = row.evidence.replaceAll('/', '\\');
		put(join(base, name), copy);
	}
	verify(result, base);
	const file = join(base, tb, 'results.json');
	const changed = readJson(file);
	changed.rows[0].seconds++;
	put(file, changed);
	assert.throws(() => verify(result, base), /第 1 行/);
});

test('按执行时间区分独立试次；超时有判分仍计入，缺失用量不补零', t => {
	const { base, batch, setup, trial, read } = fixture(t);
	Object.assign(batch, { mode: 'repeated', attempts: 2, counts: { [tb]: 2 }, report: 'report.md' });
	setup(['reman-b', 'reman-a']);
	trial();
	trial('reman-b', { agent_execution: { started_at: '2026-11-02T01:00:00Z', finished_at: '2026-11-02T01:00:03Z' },
		exception_info: { exception_type: 'AgentTimeoutError' }, agent_result: {}, verifier_result: { rewards: { reward: 0 } } });
	const result = read();
	const total = result.files.get('results.json').totals.reman;
	assert.deepEqual(result.rows.map(r => [r.attempt, r.reward, r.retest]), [[1, 1, false], [2, 0, false]]);
	assert.equal(total.runs, 2);
	assert.equal(total.cost, null);
	assert.equal(total.hit, null);
	const report = '| `task` | 1 | **1.00** | ok | 1 分 00 秒 |\n| `task` | 2 | 0.00 | no | 3 秒 |';
	writeFileSync(join(base, batch.report), report);
	verify(result, base);
	writeFileSync(join(base, batch.report), report.replace('3 秒', '30 秒'));
	assert.throws(() => verify(result, base), /用时不符/);
});

test('不假定价格、拒绝缺判分、负用量或其他配置模型', t => {
	const { batch, setup, trial, read } = fixture(t);
	delete batch.pricePerMillion;
	setup();
	trial();
	assert.equal(read().rows[0].cost, null);
	trial('reman-a', { verifier_result: null });
	assert.throws(read, /缺少判分/);
	trial('reman-a', { agent_result: { n_input_tokens: 1, n_cache_tokens: 2 } });
	assert.throws(read, /Token 数无效/);
	trial('reman-a', { config: { agent: { model_name: 'other' } } });
	assert.throws(read, /模型/);
});

test('PB 的 input 即未命中；跳过不算通过，拒绝模拟运行和空判分', t => {
	const { batch, evidence, setup, read } = fixture(t);
	const task = 'owner__tool.abc';
	const run = `1114-0010-cc-${task}`;
	const dir = join(evidence, pb, run);
	batch.counts = { [pb]: 1 };
	setup([run]);
	const meta = { agent: 'cc', task, elapsed_seconds: 3, usage: { input: 2, cacheRead: 10, output: 4 } };
	const evaluation = join(dir, task, `${task}.eval.json`);
	put(join(dir, 'run.json'), meta);
	put(evaluation, { test_results: [{ status: 'passed' }, { status: 'skipped' }] });
	const [row] = read().rows;
	assert.deepEqual([row.task, row.hit, row.miss, row.tests_passed, row.reward], ['tool', 10, 2, 1, 0]);
	put(evaluation, { test_results: [] });
	assert.throws(read, /判分/);
	put(join(dir, 'run.json'), { ...meta, dry_run: true });
	assert.throws(read, /模拟运行/);
});

test('CLI 缺少批次或证据时失败；默认只读，拒绝覆写及混用核验、导出', t => {
	const { base, trial } = fixture(t);
	mkdirSync(join(base, 'lib'));
	for (const file of ['collect-results.mjs', 'lib/evidence.mjs', 'lib/results.mjs']) copyFileSync(join(evalDir, file), join(base, file));
	const run = (...args) => spawnSync(process.execPath, [join(base, 'collect-results.mjs'), ...args], { encoding: 'utf8' });
	const out = join(base, 'new');
	const args = ['--batch', 'sample'];
	assert.equal(run().status, 1);
	assert.equal(run(...args, '--out', out).status, 1);
	trial();
	const before = readdirSync(base);
	assert.equal(run(...args).status, 0);
	assert.equal(run(...args, '--verify', '--out', out).status, 1);
	assert.deepEqual(readdirSync(base), before);
	assert.equal(run(...args, '--out', out).status, 0);
	assert.equal(readJson(join(out, tb, 'results.json')).rows.length, 1);
	assert.equal(run(...args, '--out', out).status, 1);
});
