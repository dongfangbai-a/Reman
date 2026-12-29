import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { evalDir, readBatch, readJson } from './lib/evidence.mjs';
import { buildPackage, inspectPackage } from './lib/public-evidence.mjs';
import { collect, verify } from './lib/results.mjs';

function put(file, data) {
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, JSON.stringify(data));
}

function fixture(t) {
	const base = mkdtempSync(join(evalDir, '.pack-test-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const root = join(base, 'evidence');
	const tb = 'terminal-bench';
	const pb = 'programbench';
	const trial = 'example__abcd123';
	const task = 'owner__tool.abc';
	const runs = ['reman-1112-1808', `1114-0000-cc-${task}`];
	const secret = 'PRIVATE_SENTINEL_NOT_FOR_EXPORT';
	put(join(base, 'batches.json'), { sample: { mode: 'first-run', counts: { [tb]: 1, [pb]: 1 }, source: tb, model: 'demo' } });
	put(join(base, 'evidence-batches.json'), { batches: [{ batch: 'sample', runs }] });
	const dir = join(root, tb, runs[0], trial);
	const trialFile = join(dir, 'result.json');
	put(trialFile, {
		trial_name: trial, task_name: `terminal-bench/example`, source: tb,
		config: { agent: { model_name: `${secret}/demo`, env: { key: secret } } }, agent_info: { name: 'reman-runtime' },
		agent_execution: { started_at: '2026-11-01T01:00:00Z', finished_at: '2026-11-01T01:02:03.456Z' },
		verifier_result: { rewards: { reward: 1 }, log: secret }, agent_result: { metadata: secret },
	});
	for (const name of ['secret-key', 'access-token', 'runtime.sqlite', 'models.json', 'artifacts/result.json']) put(join(dir, name), secret);
	put(join(root, tb, 'unrelated', 'other__test123', 'result.json'), secret);
	put(join(root, pb, runs[1], 'run.json'), { agent: 'cc', task, log: secret, elapsed_seconds: 23, usage: { input: 5, cacheRead: 2, output: 1 } });
	put(join(root, pb, runs[1], task, `${task}.eval.json`), { test_results: [{ name: secret, status: 'passed' }, { log: secret, status: 'skipped' }] });
	for (const [path, data] of collect('sample', { base }).files) put(join(base, path), data);
	const build = () => buildPackage('sample', readBatch('sample', { base }), base);
	return { base, root, secret, trialFile, runs, build };
}

test('白名单投影，不透传日志、模型前缀、测试名、额外文件及旁支；不改变原件', t => {
	const { base, trialFile, secret, runs, build } = fixture(t);
	const before = readFileSync(trialFile);
	const { bytes, manifest } = build();
	const raw = gunzipSync(bytes).toString();
	assert(!raw.includes(secret));
	assert(!JSON.stringify(manifest).includes(secret));
	assert.deepEqual(manifest.runs, runs);
	assert.equal(manifest.missingUsage, 1);
	const [tb, pb] = JSON.parse(raw).records;
	assert.deepEqual(Object.keys(tb), ['run', 'trial', 'started', 'seconds', 'usageSource', 'hit', 'miss', 'output', 'reward']);
	assert.deepEqual(Object.keys(pb), ['run', 'seconds', 'usageSource', 'hit', 'miss', 'output', 'statuses']);
	assert.deepEqual(pb.statuses, ['passed', 'skipped']);
	assert.equal(tb.hit, null);
	assert.deepEqual(build().bytes, bytes);
	assert.deepEqual(readFileSync(trialFile), before);
	const restored = join(base, 'restored');
	for (const [path, data] of inspectPackage('sample', bytes, base).files) put(join(restored, path), data);
	verify(collect('sample', { base, evidence: join(restored, 'eval/evidence') }), base);
});

test('拒绝附加字段、错批、目录注入、重复场次、异常枚举、改分和损坏的压缩包', t => {
	const { base, build } = fixture(t);
	const { bytes } = build();
	const inspect = value => inspectPackage('sample', value, base);
	for (const mutate of [
		p => p.records[0].env = 'not-allowed', p => p.batch = 'another',
		p => p.records[0].trial = '../escape', p => p.records[1] = p.records[0],
		p => p.records[1].statuses[0] = 'unknown', p => p.records[0].reward = 0,
		p => p.records[0].output = -1, p => p.records.pop(),
		p => p.records[0].usageSource = 'model_requests', p => p.records[1].usageSource = 'agent_result',
	]) {
		const obj = JSON.parse(gunzipSync(bytes));
		mutate(obj);
		assert.throws(() => inspect(gzipSync(JSON.stringify(obj) + '\n')));
	}
	assert.throws(() => inspect(bytes.subarray(0, 32)));
});

test('未通过正式成绩核验时不能打包', t => {
	const { trialFile, build } = fixture(t);
	const record = readJson(trialFile);
	record.verifier_result.rewards.reward = 0;
	put(trialFile, record);
	assert.throws(build, /不符/);
});

test('预演和检查不写索引；拒绝旧参数、额外文件、摘要不符和目标目录复用', t => {
	const { base, root } = fixture(t);
	mkdirSync(join(base, 'lib'));
	for (const name of ['pack-evidence.mjs', 'lib/evidence.mjs', 'lib/results.mjs', 'lib/public-evidence.mjs']) copyFileSync(join(evalDir, name), join(base, name));
	const out = join(base, 'export');
	const restore = join(base, 'restored');
	const cli = (...args) => spawnSync(process.execPath, [join(base, 'pack-evidence.mjs'), '--batch', 'sample', ...args], { encoding: 'utf8' }).status;
	const before = readdirSync(base);
	const index = readFileSync(join(base, 'evidence-batches.json'));
	assert.equal(cli(), 0);
	assert.equal(cli('--index-only'), 1);
	assert.equal(cli('--release-tag', 'demo'), 1);
	assert.equal(cli('--dry-run', '--out', out), 1);
	assert.equal(cli('--out', root), 1);
	assert.deepEqual(readdirSync(base), before);
	assert.equal(cli('--out', out), 0);
	assert.equal(cli('--out', out), 1);
	assert.deepEqual(readdirSync(out).sort(), ['manifest.json', 'sample-scores.json.gz']);
	assert.equal(cli('--check', out, '--restore', restore), 0);
	assert.equal(cli('--check', out, '--restore', restore), 1);
	const file = join(out, 'manifest.json');
	const text = readFileSync(file, 'utf8');
	writeFileSync(file, text.replace(/"sha256": "\w+"/, '"sha256": "incorrect"'));
	assert.equal(cli('--check', out), 1);
	writeFileSync(file, text);
	assert.equal(cli('--check', out), 0);
	writeFileSync(join(out, 'runtime.sqlite'), 'not permitted');
	assert.equal(cli('--check', out), 1);
	assert.deepEqual(readFileSync(join(base, 'evidence-batches.json')), index);
});
