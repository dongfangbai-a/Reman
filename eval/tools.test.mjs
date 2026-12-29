import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspect } from './inspect-context.mjs';
import { evalDir } from './lib/evidence.mjs';

function fixture(t) {
	const dir = mkdtempSync(join(evalDir, '.tools-test-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test('CC 同长度不同 ID 的流式更新不会改错消息位置，result 不作为请求', async t => {
	const file = join(fixture(t), 'events.jsonl');
	const event = (id, input_tokens) => ({ type: 'assistant', message: { id, usage: { input_tokens } } });
	writeFileSync(file, [event('a', 100000), event('b', 100000), event('b', 200000), event('c', 90000),
		{ type: 'result', usage: { input_tokens: 900000 } }].map(e => JSON.stringify(e)).join('\n'));
	assert.deepEqual(await inspect('cc', file), { samples: 3, gaps: 0, peak: 200000, estimatedCompactions: 1,
		drops: [{ before: 200000, after: 90000 }] });
});

test('dsh 按轮次和步骤去重，缺字段不推算压缩，边界为严格大于', async t => {
	const file = join(fixture(t), 'events.jsonl');
	const lines = [200000, 200000, 120000, 70000, 300000, null, 1000].map((inputTokens, i) => JSON.stringify({
		type: 'status', phase: 'step_end', turn: 1, step: Math.max(1, i), usage: { inputTokens },
	}));
	writeFileSync(file, lines.join('\n'));
	assert.deepEqual(await inspect('dsh', file), { samples: 5, gaps: 1, peak: 300000, estimatedCompactions: 0, drops: [] });
	writeFileSync(file, 'not an event');
	assert.equal((await inspect('dsh', file)).estimatedCompactions, null);
});

test('静态库仅分析 response 序列，单独报告全部请求跨度，不把 null 转为零', async t => {
	const file = join(fixture(t), 'runtime.sqlite');
	const db = new DatabaseSync(file);
	try {
		db.exec(`CREATE TABLE model_requests (kind, input_tokens, started_at, ended_at);
			INSERT INTO model_requests VALUES ('response', 190000, 0, 100), ('optimization', 10, 500, 700),
			('response', 185000, 1000, 3000), ('response', NULL, 3001, NULL);`);
	} finally {
		db.close();
	}
	const before = readFileSync(file);
	assert.deepEqual(await inspect('reman', file), { requests: 4, spanSeconds: 3, samples: 2, gaps: 1,
		peak: 190000, estimatedCompactions: 0, drops: [] });
	assert.deepEqual(readFileSync(file), before);
	writeFileSync(file + '-wal', 'not merged');
	await assert.rejects(inspect('reman', file), /WAL/);
});

test('首批公开总表离线核验：分表漂移、缺行、PB 用例汇总或复测标志错误返回非零', t => {
	const root = fixture(t);
	const dir = join(root, 'eval');
	for (const name of ['verify-benchmarks.mjs', 'lib/evidence.mjs', 'lib/results.mjs', 'batches.json', 'evidence-batches.json',
		'results.json', 'terminal-bench/results.json', 'programbench/results.json']) {
		mkdirSync(join(dir, name, '..'), { recursive: true });
		copyFileSync(join(evalDir, name), join(dir, name));
	}
	const text = readFileSync(join(evalDir, '..', 'BENCHMARKS.md'), 'utf8');
	const run = doc => {
		writeFileSync(join(root, 'BENCHMARKS.md'), doc);
		return spawnSync(process.execPath, [join(dir, 'verify-benchmarks.mjs')], { cwd: root }).status;
	};
	assert.equal(run(text), 0);
	assert.equal(run(text.replace('56.74%', '55.74%')), 1);
	assert.equal(run(text.replace(/^\| Terminal-Bench .+$/m, '')), 1);
	assert.equal(run(text.replace('| 复测 |', '| 首跑 |')), 1);
	const path = join(dir, 'programbench/results.json');
	const result = JSON.parse(readFileSync(path));
	result.totals.cc.hit++;
	writeFileSync(path, JSON.stringify(result));
	assert.equal(run(text), 1);
});
