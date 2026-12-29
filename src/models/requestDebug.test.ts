import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { compare } from '../../scripts/compare-model-requests.ts';
import { EventHub } from '../common/events.ts';
import { addAi, temporaryDirectory, testRuntime } from '../testing.ts';
import { ModelConfig } from './config.ts';
import { listAttempts } from './requestArchive.ts';
import { ModelRequestDebug } from './requestDebug.ts';
import { requestFiles } from './requestManifest.ts';

const at = Date.UTC(2026, 11, 27);
const attempt = (requestId: number) => ({ memberId: 'M_A', runId: 7, requestId, attempt: 1, kind: 'response' as const, model: 'test', provider: 'p', startedAt: at });
const ok = { status: 'completed' as const, endedAt: at + 125 };
const json = (path: string, name: string) => JSON.parse(readFileSync(join(path, name), 'utf8'));
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const apiKey = 'api-key-for-test';
const token = 'private-runtime-token';
const body = JSON.stringify({ model: 'fake', prompt_cache_key: 'hidden-key', prompt_cache_options: { comparison_response_id: 'resp_private' },
	input: [{ role: 'user', content: [{ type: 'input_text', text: `第一行\n第二行 ${apiKey} ${token} Bearer abcdef1234` },
		{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }, { type: 'reasoning', encrypted_content: 'hidden-thinking' }],
	tools: [{ type: 'function', name: 'hidden-name', parameters: { properties: { secret: { type: 'string' } } } }],
});

test('发送时固定记录模式：关闭不采集，摘要无正文，详细分块与原始请求一一对应并遮蔽敏感值', async t => {
	const dir = temporaryDirectory(t);
	const debug = new ModelRequestDebug(dir, new EventHub(), undefined, token);
	const capture = (id: number) => debug.capture(attempt(id), body, Buffer.byteLength(body), apiKey);
	assert.equal(capture(1), undefined);
	assert.equal(existsSync(debug.state.directory!), false);
	debug.change('summary', debug.state.version);
	const first = capture(2)!;
	debug.change('full', debug.state.version);
	const second = capture(3)!;
	debug.change('off', debug.state.version);
	second(ok); first(ok);
	await debug.flush();
	const rows = await listAttempts(debug.state.directory!);
	assert.deepEqual(rows.map(r => r.requestId), [2, 3]);
	const summary = rows[0]!.path, full = rows[1]!.path;
	assert.deepEqual(readdirSync(summary).sort(), ['manifest.json', 'metadata.json']);
	const all = (path: string) => readdirSync(path).map(name => readFileSync(join(path, name), 'utf8')).join('\n');
	assert.doesNotMatch(all(summary), /第一行|hidden-name|第二行|input_image/);
	for (const path of [full, summary]) {
		assert.doesNotMatch(all(path), /api-key-for-test|private-runtime-token|hidden-key|resp_private|abcdef1234|hidden-thinking|AAAA/);
		const manifest = json(path, 'manifest.json');
		assert.deepEqual(manifest.body, { bytes: Buffer.byteLength(body), sha256: hash(body) });
		assert.equal(manifest.input[0].sha256, hash(JSON.stringify(JSON.parse(body).input[0])));
		assert.equal(manifest.tools.length, 1);
	}
	const request = json(full, 'request.json');
	assert.deepEqual(Object.keys(request), Object.keys(JSON.parse(body)));
	assert.equal(request.input[0].content[1].image_url.sha256, hash('data:image/png;base64,AAAA'));
	assert.match(readFileSync(join(full, 'blocks.txt'), 'utf8'), /\$\.input\[0\]\.content\[0\]\.text ---\n第一行\n第二行/);
	assert.equal(capture(4), undefined);
	const restart = new ModelRequestDebug(dir, new EventHub());
	assert.equal(restart.state.mode, 'off');
	assert.throws(() => restart.change('full', debug.state.version), /已变化/);
});

test('比较工具区分追加、字段顺序、文本行、图片、工具与仅空白差异，不回显值', () => {
	function diff(a: string, b: string) {
		const manifest = (s: string) => JSON.parse(requestFiles(s, false, [])['manifest.json']!);
		return compare(manifest(a), manifest(b), JSON.parse(a), JSON.parse(b)).join('\n');
	}
	const text = diff(body, body.replace('第二行', '新正文'));
	assert.match(text, /input\[0\].content\[0\].text（字符串第 2 行，第 1 列/);
	assert.doesNotMatch(text, /第二行|新正文|hidden-key/);
	assert.match(diff(body, body.replace('AAAA', 'BBBB')), /input\[0\].content\[1\].image_url/);
	assert.match(diff(body, body.replace('hidden-name', 'other')), /tools\[0\].name/);
	assert.match(diff(body, JSON.stringify({ ...JSON.parse(body), input: [...JSON.parse(body).input, {}], text: {} })), /input\[2\] 起追加 1 项/);
	assert.match(diff(body, JSON.stringify({ input: [], ...JSON.parse(body) })), /排列顺序/);
	assert.match(diff(body, ' ' + body), /不同\n顶层字段变化：无/);
});

test('记录限额跨进程轮转，只清理自己的记录；损坏 JSON、超限和链接目录不影响后续请求', async t => {
	const dir = temporaryDirectory(t);
	const debug = new ModelRequestDebug(dir, new EventHub(), undefined, '', 5600);
	debug.change('full', debug.state.version);
	const save = async (id: number, raw: string) => {
		debug.capture(attempt(id), raw, Buffer.byteLength(raw), apiKey)?.(ok);
		await debug.flush();
	};
	await save(1, '{');
	assert.match(debug.state.lastError!, /未保存/);
	assert.equal(debug.capture(attempt(1), body, 33 * 1024 * 1024, apiKey), undefined);
	await save(2, body);
	const root = debug.state.directory!;
	const file = (await listAttempts(root))[0]!.path;
	const stray = join(dirname(file), '1-response-1');
	mkdirSync(stray);
	writeFileSync(join(stray, 'metadata.json'), '{}');
	const restart = new ModelRequestDebug(dir, new EventHub(), undefined, '', 5600);
	restart.change('full', restart.state.version);
	restart.capture(attempt(3), body, Buffer.byteLength(body), apiKey)!(ok);
	await restart.flush();
	assert.equal(restart.state.lastSaved?.requestId, 3);
	assert.equal(existsSync(file), false);
	assert.equal(readFileSync(join(stray, 'metadata.json'), 'utf8'), '{}');
	const outside = temporaryDirectory(t);
	symlinkSync(outside, join(root, 'M_B'), 'junction');
	debug.capture({ ...attempt(4), memberId: 'M_B' }, body, Buffer.byteLength(body), apiKey)!(ok);
	await debug.flush();
	assert.match(debug.state.lastError!, /未保存/);
	assert.deepEqual(readdirSync(outside), []);
});

for (const mode of ['回传诊断', '明确拒绝比较后重试', '非法 JSON 纠错', '代码块纠错'] as const) test(`SDK 实际收包 → 手动压缩 → ${mode} → CLI 比较`, async t => {
	const reject = mode === '明确拒绝比较后重试';
	const correct = mode === '非法 JSON 纠错' || mode === '代码块纠错';
	const bodies: string[] = [];
	const upstream = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString();
		bodies.push(raw);
		const parsed = JSON.parse(raw);
		if (reject && parsed.prompt_cache_options) {
			res.writeHead(400, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'unsupported_parameter', param: 'prompt_cache_options', message: 'private-upstream-error' } }));
			return;
		}
		const ids = parsed.input.flatMap((item: any) => {
			const m = /^\[content (\d+)\]/.exec(item.content?.[0]?.text ?? '');
			return m ? [Number(m[1])] : [];
		});
		const plan = JSON.stringify({ ops: [{ op: 'prune', ids: ids.slice(0, 12) }], memory: [] });
		const invalid = mode === '代码块纠错' ? ['```json', plan, '```'].join('\n') : '{';
		const text = bodies.length === 1 ? '好' : correct && bodies.length === 2 ? invalid : plan;
		const response = { id: 'resp_previous', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
			// 40 条合成消息约 67K，实报需让分摊后的历史超过 48K 手动门槛。
			usage: { input_tokens: 74000, output_tokens: 17, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
			...(parsed.prompt_cache_options && { prompt_cache_diagnostics: { type: 'cache_miss', reason: 'input_changed', cache_missed_tokens: 40000 } }) };
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
	});
	await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
	const { port } = upstream.address() as AddressInfo;
	const model = 'gpt-6.3-astra';
	const models = new ModelConfig(() => ({ defaultModel: { provider: 'test', model }, providers: [{ id: 'test', baseUrl: `http://127.0.0.1:${port}`, apiKey, models: [{ model, contextWindow: 512000 }] }] }));
	const runtime = testRuntime(t, { models });
	const { memberId } = addAi(runtime, '沈安');
	const debug = runtime.requestDebug;
	const root = debug.state.directory!;
	try {
		runtime.runs.start();
		debug.change('full', debug.state.version);
		runtime.runs.pause(memberId);
		for (let i = 0; i < 40; i++) runtime.timeline.appendUserInput(memberId, { text: `讨论${i} ${'历史内容'.repeat(550)}` });
		runtime.runs.resume(memberId);
		await runtime.runs.idle();
		runtime.runs.optimize(memberId);
		await runtime.runs.idle();
		await debug.flush();
		const rows = await listAttempts(root);
		assert.deepEqual(rows.map(r => r.attempt), reject ? [1, 1, 2] : correct ? [1, 1, 1] : [1, 1]);
		assert.equal(rows.length, bodies.length);
		for (const [i, row] of rows.entries()) {
			const manifest = json(row.path, 'manifest.json');
			assert.equal(manifest.body.sha256, hash(bodies[i]!));
			assert.equal(json(row.path, 'metadata.json').bodyBytes, Buffer.byteLength(bodies[i]!));
			for (const name of readdirSync(row.path)) assert.doesNotMatch(readFileSync(join(row.path, name), 'utf8'), /resp_previous|api-key-for-test|private-upstream-error/);
		}
		const [ordinary, first, second] = bodies.map(body => JSON.parse(body));
		const { input: history, ...ordinaryParams } = ordinary;
		assert.ok(!('text' in ordinaryParams) && !('tool_choice' in ordinaryParams));
		assert.ok(!('prompt_cache_options' in ordinaryParams));
		for (const request of [first, second].filter(Boolean)) {
			const { input, prompt_cache_options, ...params } = request;
			assert.deepEqual(params, ordinaryParams);
			assert.deepEqual(input.slice(0, history.length), history);
			assert.deepEqual(prompt_cache_options, reject && request === second ? undefined : { comparison_response_id: 'resp_previous' });
		}
		assert.equal(first.input.at(-1).role, 'developer');
		assert.match(first.input.at(-1).content[0].text, /one valid JSON object.*ops and memory/);
		const result = runtime.timeline.all(memberId).find(item => item.kind === 'optimization');
		assert.ok(result?.kind === 'optimization' && result.optimization.status === 'completed');
		assert.equal(result.optimization.requests.length, correct ? 2 : 1);
		for (const entry of result.optimization.requests) assert.deepEqual(entry.formatFallbackRequestIds, []);
		if (reject) assert.deepEqual(second.input, first.input);
		if (correct) {
			assert.deepEqual(second.input.slice(0, first.input.length), first.input);
			assert.match(second.input.at(-1).content[0].text, /not the required JSON format/);
			assert.match(second.input.at(-1).content[0].text, /one valid JSON object.*No Markdown/);
		}
		assert.equal(json(rows[1]!.path, 'metadata.json').comparisonRequestId, rows[0]!.requestId);
		const last = json(rows.at(-1)!.path, 'metadata.json');
		assert.equal(last.status, 'completed');
		assert.equal(last.cacheDiagnostic.type, reject ? 'unsupported' : 'cache_miss');
		if (reject) assert.equal(json(rows[1]!.path, 'metadata.json').comparisonRejected, true);
		else assert.equal(last.cacheDiagnostic.reason, 'input_changed');
		assert.equal(last.usage.cachedTokens, 0);
		const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/compare-model-requests.ts', '--data-dir', dirname(dirname(root)), ...args], { encoding: 'utf8' });
		const report = run('--member', memberId);
		assert.match(report, /对应本地请求 #1/);
		assert.match(report, /\+prompt_cache_options/);
		assert.doesNotMatch(report, /\+text/);
		assert.doesNotMatch(report, /历史内容|resp_previous|api-key-for-test/);
		if (reject) assert.match(run(`${rows[1]!.requestId}:1`, `${rows[1]!.requestId}:2`), /-prompt_cache_options/);
	} finally {
		await runtime.close();
		upstream.closeAllConnections();
		upstream.close();
	}
});
