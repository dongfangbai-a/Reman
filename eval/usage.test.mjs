import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { evalDir, readBatch } from './lib/evidence.mjs';
import { buildPackage, inspectPackage } from './lib/public-evidence.mjs';
import { collect, verify } from './lib/results.mjs';
import { costOf } from './pricing.mjs';
import { snapshotReader } from './terminal-bench/tools/timeout-usage.mjs';

function isolated(t) {
	const root = mkdtempSync(join(evalDir, '.usage-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

test('只读指定的独立静态库，拒绝近似挂载、重复、旁路日志和无效请求', t => {
	const root = isolated(t);
	const key = 'demo-fh-a1-1204-0900';
	const dir = join(root, key);
	mkdirSync(dir);
	const path = join(dir, 'runtime.sqlite');
	const update = sql => {
		const db = new DatabaseSync(path);
		try { db.exec(sql); } finally { db.close(); }
	};
	update(`PRAGMA journal_mode=WAL;
		CREATE TABLE model_requests (model, status, input_tokens, cached_tokens, output_tokens);
		INSERT INTO model_requests VALUES ('demo','completed',100,60,9),('demo','running',NULL,NULL,NULL);`);
	const before = readFileSync(path);
	const mount = { type: 'bind', target: '/opt/reman/data', source: `/not-a-real-host/tb-live/${key}` };
	const info = { model: 'demo', task: 'demo', mounts: [mount] };
	const read = snapshotReader(root);
	assert.throws(() => read({ ...info, mounts: [mount, mount] }), /唯一/);
	assert.throws(() => read({ ...info, mounts: [{ ...mount, source: mount.source.replace('0900', '0901') }] }), /精确/);
	assert.throws(() => read({ ...info, task: 'other' }), /精确/);
	assert.deepEqual(read(info), { hit: 60, miss: 40, output: 9, completed: 1, unreported: 1 });
	assert.throws(() => read(info), /重复/);
	assert.throws(() => snapshotReader(root)({ ...info, model: 'other' }), /模型/);
	assert.deepEqual(readFileSync(path), before);
	assert.deepEqual(readdirSync(dir), ['runtime.sqlite']);
	update("UPDATE model_requests SET cached_tokens=NULL WHERE status='completed'");
	assert.throws(() => snapshotReader(root)(info), /用量异常/);
	writeFileSync(path + '-wal', 'unmerged');
	assert.throws(() => snapshotReader(root)(info), /WAL/);
});

function fixture(t) {
	const root = isolated(t);
	const base = join(root, 'eval');
	const run = 'reman-1204-0900-demo';
	const trial = 'demo__aA12345';
	const dir = join(base, 'evidence', 'terminal-bench', run, trial);
	mkdirSync(dir, { recursive: true });
	const put = (path, data) => writeFileSync(join(base, path), JSON.stringify(data));
	const batch = { mode: 'repeated', source: 'tb', model: 'demo', attempts: 1, counts: { 'terminal-bench': 1 },
		pricePerMillion: { currency: 'USD', hit: 0.007, miss: 0.3, output: 1.2 }, timeoutUsage: 'usage.json', report: 'report.md', usageSha256: 'initial' };
	const raw = { source: 'tb', task_name: 'terminal-bench/demo', trial_name: trial, config: { agent: { model_name: 'demo' } },
		agent_info: { name: 'reman-runtime' }, agent_execution: { started_at: '2026-12-04T09:00:00Z', finished_at: '2026-12-04T09:01:00Z' },
		verifier_result: { rewards: { reward: 1 } }, exception_info: { exception_type: 'AgentTimeoutError' } };
	const record = { run, trial, hit: 1_000_000, miss: 100_000, output: 10_000, completed: 7, unreported: 1 };
	const trialFile = join('evidence', 'terminal-bench', run, trial, 'result.json');
	put(trialFile, raw);
	put('usage.json', [record]);
	put('batches.json', { demo: batch });
	put('evidence-batches.json', { batches: [{ batch: 'demo', runs: [run] }] });
	writeFileSync(join(base, batch.report), '| `demo` | 1 | 1.00 | ok | 1 分 00 秒 | 1.10m | 1.00m | 10.0k |');
	writeFileSync(join(root, 'BENCHMARKS.md'), `| 通过率 | 100.0%（1 / 1） |
| 平均每次任务花费 | $0.049 |
| 平均每次任务用时 | 1.0 分 |
| 每次通过花费 | $0.049 |
| 每次通过用时 | 1.0 分 |`);
	const read = () => collect('demo', { base });
	batch.usageSha256 = read().usageDigest;
	put('batches.json', { demo: batch });
	return { root, base, raw, record, put, trialFile, batch, read };
}

test('只补登记的超时试次，拒绝错配、重复、覆盖部分回报和单价漂移', t => {
	const { base, raw, record, put, trialFile, batch, read } = fixture(t);
	verify(read(), base);
	put('usage.json', [{ ...record, trial: 'demo__bB12345' }]);
	assert.throws(read, /对应试次/);
	put('usage.json', [record, record]);
	assert.throws(read, /重复/);
	put('usage.json', [record]);
	put(trialFile, { ...raw, agent_result: { n_output_tokens: 0 } });
	assert.throws(read, /不得覆盖/);
	put(trialFile, { ...raw, exception_info: null });
	assert.equal(read().rows[0].cost, null);
	put(trialFile, raw);
	batch.pricePerMillion.hit += 0.000001;
	put('batches.json', { demo: batch });
	assert.throws(() => verify(read(), base), /单价/);
});

test('公开包保留补录来源，无需补录表即可恢复、核验、重打；一枚 Token 或未回报数漂移也拒绝', t => {
	const { root, base, batch } = fixture(t);
	const { manifest, bytes } = buildPackage('demo', readBatch('demo', { base }), base);
	assert.equal(manifest.supplemented, 1);
	assert.equal(manifest.unreportedRequests, 1);
	assert.deepEqual(manifest.pricePerMillion, batch.pricePerMillion);
	rmSync(join(base, 'usage.json'));
	const { files, result } = inspectPackage('demo', bytes, base);
	assert.equal(result.rows[0].cost, 0.049);
	const restore = join(root, 'restore');
	for (const [path, data] of files) {
		assert.equal(data.agent_result, undefined);
		assert.equal(data.reman_usage.unreported, 1);
		mkdirSync(join(restore, path, '..'), { recursive: true });
		writeFileSync(join(restore, path), JSON.stringify(data));
	}
	const evidence = join(restore, 'eval', 'evidence');
	assert.deepEqual(buildPackage('demo', readBatch('demo', { base, evidence }), base).bytes, bytes);
	for (const field of ['hit', 'unreported', 'completed']) {
		const payload = JSON.parse(gunzipSync(bytes));
		payload.records[0][field]++;
		assert.throws(() => inspectPackage('demo', gzipSync(JSON.stringify(payload) + '\n'), base), /基准不符/);
	}
	writeFileSync(join(root, 'BENCHMARKS.md'), '| 通过率 | 99.9% |');
	assert.throws(() => inspectPackage('demo', bytes, base), /通过率/);
});

test('独立估算不猜模型或缺失段，不把命中大于输入的记录截断', () => {
	const usage = { input: 100, cached: 60, output: 1 };
	assert.equal(costOf('unknown', usage), null);
	assert.equal(costOf('deepseek-flash', { input: 100 }), null);
	assert.equal(costOf('deepseek-flash', { ...usage, cached: 101 }), null);
	assert.equal(costOf('deepseek-flash', { input: 0, cached: 0, output: 0 }).total, 0);
});
