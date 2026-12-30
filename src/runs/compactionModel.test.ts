import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Secrets } from '../common/secrets.ts';
import type { IMemberDefinition } from '../members/definition.ts';
import { PendingFileOperationError } from '../members/fileOperations.ts';
import { ModelError, requestBody, type IModelRequest, type IModelResponse } from '../models/client.ts';
import type { Optimizer } from './optimizer.ts';
import { ModelConfig } from '../models/config.ts';
import { Runtime } from '../runtime.ts';
import { addAi, isCompaction, temporaryDirectory } from '../testing.ts';
import { readRunDiagnostics } from './requestDiagnostics.ts';
import { ESTIMATE_VERSION, estimateTokens } from './tokens.ts';

const conversation = { provider: 'main', model: 'large' };
const cheap = { provider: 'other', model: 'small' };
const globalChoice = { mode: 'global' } as const;
const custom = { mode: 'custom', ...cheap } as const;
const say = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const prune = (ids: number[]) => [say(JSON.stringify({ ops: [{ op: 'prune', ids }], memory: [] }))];
const estimate = (request: IModelRequest) => estimateTokens(request.input) + estimateTokens(request.tools);
const ids = (request: IModelRequest) => request.input.flatMap(item => {
	const text = (item as { content?: { text?: string }[] }).content?.[0]?.text ?? '';
	const match = /^\[content (\d+)\]/.exec(text);
	return match ? [Number(match[1])] : [];
});

/** 两个供应商，压缩模型默认不能看图。可在请求期间更改保存的配置，或关闭后用同一数据库重新启动。 */
function setup(t: TestContext, definition: IMemberDefinition, chatWindow = 200_000, smallWindow = 64_000) {
	// Node 按注册顺序清理，Windows 下要先关闭 SQLite 再清理目录。
	let runtime: Runtime;
	t.after(() => runtime?.close());
	const directory = temporaryDirectory(t);
	let now = Date.now();
	const secrets = Secrets.temporary();
	const config = {
		defaultModel: conversation,
		defaultReasoning: undefined as string | undefined,
		providers: [
			{ id: 'main', apiKey: 'main-key', baseUrl: 'https://main.test', models: [{ model: 'large', vision: true, contextWindow: chatWindow }] },
			{ id: 'other', apiKey: 'cheap-key', baseUrl: 'https://other.test', models: [{ model: 'small', contextWindow: smallWindow, maxOutputTokens: 1234 }] },
		],
		compactionModel: { enabled: true, ...cheap, reasoning: 'low' },
	};
	const requests: IModelRequest[] = [];
	const client = {
		reply: (request: IModelRequest): IModelResponse => ({ output: isCompaction(request) ? prune(ids(request).slice(0, 10)) : [say('好')], usage: undefined }),
		async respond(request: IModelRequest) {
			requests.push(request);
			return this.reply(request);
		},
	};
	const open = () => new Runtime(join(directory, 'test.db'), {
		dataDirectory: directory, ...runtimeDirectories(directory), portableGitDirectory: null, now: () => now, secrets,
		models: new ModelConfig(() => config), modelClient: client,
	});
	runtime = open();
	const { memberId } = addAi(runtime, '闻溪', { reasoning: 'high', ...definition });
	runtime.runs.start();
	return {
		get runtime() { return runtime; }, memberId, config, requests, client,
		async restart() {
			await runtime.close();
			runtime = open();
			runtime.memberFolders.sync();
			runtime.runs.start();
			await runtime.runs.idle();
		},
		async send(count: number) {
			runtime.runs.pause(memberId);
			for (let i = 0; i < count; i++) runtime.timeline.appendUserInput(memberId, { text: `第${i}条 ${'讨论'.repeat(1000)}` });
			runtime.runs.resume(memberId);
			await runtime.runs.idle();
		},
		async optimize(idle = false) {
			if (idle) {
				now += 55 * 60_000;
				runtime.runs.checkIdleCompaction();
			} else runtime.runs.optimize(memberId);
			await runtime.runs.idle();
		},
		records: () => runtime.timeline.all(memberId).flatMap(item => item.kind === 'optimization' ? [item.optimization] : []),
	};
}

test('独立整理模型也在下一次发送时采用成员快速模式，上游未报不当成未请求', async t => {
	const run = setup(t, { compactionModel: custom });
	await run.send(40);
	assert.ok(run.requests.length > 0);
	assert.ok(run.requests.every(request => !('service_tier' in requestBody(request))));
	run.runtime.memberFolders.setModel(run.memberId, null, 'high', true);
	await run.optimize();
	assert.equal(run.records().at(-1)?.status, 'completed');
	const request = run.requests.at(-1)!;
	assert.equal(request.model, 'small');
	assert.equal(requestBody(request).service_tier, 'priority');
	const saved = run.runtime.db.get<Record<string, unknown>>("SELECT requested_fast_mode, response_service_tier FROM model_requests WHERE kind = 'optimization' ORDER BY request_id DESC LIMIT 1");
	assert.deepEqual({ ...saved }, { requested_fast_mode: 1, response_service_tier: null });
	await run.restart();
	assert.equal(run.runtime.members.requireAi(run.memberId).fastMode, true);
});

for (const trigger of ['manual', 'idle', 'before_request', 'after_run'] as const) {
	test(`专用压缩模型：${trigger} 按对话窗口触发、按较小窗口分段，普通回复保持原模型`, async t => {
		const auto = trigger === 'before_request' || trigger === 'after_run';
		const run = setup(t, {
			compactionModel: trigger === 'manual' ? custom : globalChoice,
			idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 },
		}, auto ? 100_000 : 200_000);
		if (trigger === 'after_run') run.client.reply = req => ({
			output: isCompaction(req) ? prune(ids(req).slice(0, 10)) : [say('A'.repeat(50_000))], usage: undefined,
		});
		if (auto) {
			await run.send(22);
			assert.equal(run.records().length, 0);
			await run.send(trigger === 'before_request' ? 22 : 10);
		} else {
			await run.send(34);
			await run.send(24);
			assert.equal(run.records().length, 0);
			await run.optimize(trigger === 'idle');
		}
		const [record] = run.records();
		assert.equal(record?.trigger, trigger);
		assert.equal(record.status, 'completed', record.error ?? '');
		assert.equal(run.records().length, 1);
		assert.equal(run.runtime.runs.contextUsage(run.memberId).contextWindow, auto ? 100_000 : 200_000);
		const effort = trigger === 'manual' ? null : 'low';
		assert.deepEqual(record.compactionModel, { ...cheap, source: trigger === 'manual' ? 'custom' : 'global', reasoning: effort });
		const calls = run.requests.filter(isCompaction);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.connection.apiKey, 'cheap-key');
		assert.equal(calls[0]!.model, 'small');
		assert.ok(!('text' in requestBody(calls[0]!)));
		assert.equal(calls[0]!.maxOutputTokens, 1234);
		assert.equal(calls[0]!.reasoningEffort, effort);
		assert.equal(estimate(calls[0]!), record.partialTokens);
		assert.ok(estimate(calls[0]!) <= 51_200);
		assert.ok(run.requests.filter(req => !isCompaction(req)).every(req => req.model === 'large' && req.reasoningEffort === 'high'));
		if (trigger === 'before_request') assert.equal(run.requests.at(-1)!.model, 'large');
	});
}

test('专用压缩模型：同一轮纠错沿用首份选择，下一轮读取新设置，用量按实际供应商记账', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 200_000, 140_000);
	await run.send(46);
	let attempt = 0;
	run.client.reply = req => {
		if (++attempt === 1) run.config.compactionModel.enabled = false;
		return { output: attempt === 1 ? [say('坏方案')] : prune(ids(req).slice(0, 6)), usage: { inputTokens: estimate(req), cachedTokens: 0, outputTokens: 3 } };
	};
	await run.optimize();
	assert.deepEqual(run.requests.slice(1).map(r => [r.model, r.reasoningEffort]), [['small', 'low'], ['small', 'low']]);
	assert.ok(run.requests.slice(1).every(r => isCompaction(r) && !('text' in requestBody(r))));
	assert.equal(run.records()[0]?.compactionRatio, 1);
	assert.equal(run.runtime.runs.usage().groups.find(group => group.provider === 'other')?.requests, 2);
	await run.optimize();
	assert.deepEqual(run.records()[1]?.compactionModel, { ...conversation, source: 'conversation', reasoning: 'high' });
	assert.ok(isCompaction(run.requests.at(-1)!));
});

test('没有指定输出格式，上游即使报格式错误也不再额外请求或消耗纠错机会', async t => {
	const run = setup(t, {});
	await run.send(46);
	const rejected = { source: 'sdk.http', httpStatus: 400, parameter: 'text.format' } as const;
	const failures = [
		new ModelError('http_400', 'fixture', rejected),
		new ModelError('http_422', 'fixture', { ...rejected, httpStatus: 422, parameter: 'response_format.type' }),
		new ModelError('response_failed', 'fixture', { source: 'response.failed', upstreamStatus: 400, code: 'unsupported_response_format' }),
		new ModelError('http_400', 'fixture', { ...rejected, retryAllowed: false }),
		new ModelError('http_400', 'fixture', rejected, { inputTokens: 1 }),
		new ModelError('http_400', 'fixture', { ...rejected, code: 'context_length_exceeded' }),
		new ModelError('http_403', 'fixture', { ...rejected, httpStatus: 403 }),
	];
	for (const failure of failures) {
		const before = run.requests.length;
		run.client.reply = () => { throw failure; };
		await run.optimize();
		assert.equal(run.requests.length, before + 1);
		assert.ok(!('text' in requestBody(run.requests.at(-1)!)));
		assert.equal(run.records().at(-1)?.requests.length, 1);
		assert.deepEqual(run.records().at(-1)?.requests[0]?.formatFallbackRequestIds, []);
		assert.equal(run.records().at(-1)?.status, 'failed');
	}
});

for (const failure of ['引用丢失', '窗口过小', '上游出错'] as const) {
	test(`专用压缩模型：${failure} 不影响无需整理的对话，绝不让对话模型代为整理`, async t => {
		const run = setup(t, { compactionModel: globalChoice }, 100_000, failure === '窗口过小' ? 1000 : 100_000);
		if (failure === '引用丢失') run.config.providers.pop();
		run.client.reply = req => {
			if (isCompaction(req)) throw new ModelError('server', '服务停止', false);
			return { output: [say('好')], usage: undefined };
		};
		await run.send(22);
		assert.equal(run.requests.length, 1);
		assert.equal(run.records().length, 0);
		await run.send(22);
		const [record] = run.records();
		assert.equal(record?.status, 'failed');
		assert.match(record.error!, failure === '引用丢失' ? /压缩模型.*不可用.*设置 → 模型/ : failure === '窗口过小' ? /压缩模型上限 1000/ : /调用模型出错/);
		assert.equal(record.requests.length, failure === '上游出错' ? 1 : 0);
		assert.equal(run.requests.filter(r => isCompaction(r) && r.model === 'large').length, 0);
		assert.ok(run.runtime.runs.hasPendingWake(run.memberId));
	});
}

test('跨模型整理后重开 SQLite，沿用对话校准和后续变化，不误触发七成整理，也不拿压缩用量校准新对话模型', async t => {
	const run = setup(t, { compactionModel: custom }, 200_000, 350_000);
	run.client.reply = req => ({
		output: isCompaction(req) ? prune(ids(req).slice(0, 5)) : [
			{ type: 'reasoning', summary: [{ type: 'summary_text', text: '想'.repeat(70_000) }] }, say('好'),
		],
		usage: {
			inputTokens: isCompaction(req) ? estimate(req) : estimateTokens([...req.tools, ...req.input].filter(item => !('type' in item) || item.type !== 'reasoning')),
			cachedTokens: 0, outputTokens: 1,
		},
	});
	await run.send(32);
	await run.send(10);
	assert.equal(run.records().length, 0);
	await run.optimize();
	const record = run.records()[0]!;
	assert.equal(record.status, 'completed');
	assert.ok(record.estimate.after! > 140_000);
	const calibration = record.conversationCalibration!;
	assert.equal(calibration.model, 'large');
	assert.ok(calibration.tokens < 140_000 && calibration.ratio === undefined);
	assert.equal(record.contextUsage?.after?.basis, 'scaled');
	assert.equal(record.compactionRatio, 1);
	const usage = () => run.runtime.runs.contextUsage(run.memberId).usedTokens;
	assert.equal(usage(), calibration.tokens);
	await run.restart();
	assert.equal((await run.runtime.runs.contextPreview(run.memberId)).calibrationBasis, 'scaled');
	assert.ok(Math.abs(usage() - calibration.tokens) < 200);
	run.runtime.runs.pause(run.memberId);
	run.runtime.timeline.appendUserInput(run.memberId, { text: '新的内容'.repeat(2000) });
	assert.ok(usage() > calibration.tokens && usage() < 140_000);
	run.client.reply = () => ({ output: [say('读过了')], usage: undefined });
	run.runtime.runs.resume(run.memberId);
	await run.runtime.runs.idle();
	assert.equal(run.records().length, 1);
	assert.equal(run.requests.at(-1)!.model, 'large');
	run.runtime.memberFolders.setModel(run.memberId, { provider: 'other', name: 'small' }, null);
	assert.equal((await run.runtime.runs.contextPreview(run.memberId)).calibrationBasis, 'estimate');
});

for (const interruption of ['提交前', '替换前', '替换后'] as const) {
	test(`整理和记忆在${interruption}中断，重启沿用已返回的方案或已提交的应用`, async t => {
		const run = setup(t, {}, 200_000);
		await run.send(38);
		const { runtime, memberId } = run;
		const path = join(runtime.memberFolders.directory, runtime.members.requireAi(memberId).name, 'memory.md');
		runtime.memories.write(memberId, '初始记忆', true);
		run.client.reply = req => ({
			output: isCompaction(req) ? [say(JSON.stringify({ ops: [{ op: 'prune', ids: ids(req).slice(0, 20) }],
				memory: [{ op: 'memory_add', text: '整理所得' }] }))] : [say('好')],
			usage: undefined,
		});
		const files = runtime.memberFiles as unknown as { finish(): void; replaceTarget(staging: string, target: unknown): void };
		if (interruption === '提交前') {
			t.mock.method(runtime.timeline, 'updateOptimization', () => { throw new Error('interrupted'); });
		} else if (interruption === '替换前') {
			t.mock.method(files, 'finish', () => { throw new PendingFileOperationError('test', 'interrupted'); });
		} else {
			const replace = files.replaceTarget.bind(files);
			t.mock.method(files, 'replaceTarget', (staging: string, target: unknown) => {
				replace(staging, target);
				throw new Error('interrupted');
			});
		}
		await run.optimize();
		const committed = interruption !== '提交前';
		assert.deepEqual(run.records().map(record => record.status), committed ? ['completed'] : []);
		if (!committed) assert.equal(runtime.runs.stopReason(memberId)?.status, 'interrupted');
		assert.equal(runtime.db.all('SELECT 1 FROM pending_file_operations').length, committed ? 1 : 0);
		assert.equal(readFileSync(path, 'utf8'), interruption === '替换后' ? '初始记忆\n整理所得\n' : '初始记忆\n');
		const count = run.requests.length;
		for (let restart = 0; restart < 2; restart++) {
			await run.restart();
			assert.equal(run.runtime.memories.read(memberId), '初始记忆\n整理所得');
			assert.equal(run.runtime.db.all('SELECT 1 FROM pending_file_operations').length, 0);
			assert.deepEqual(readdirSync(join(run.runtime.memberFolders.directory, '.pending-file-operations')), []);
			assert.deepEqual(run.records().map(record => record.status), ['completed']);
			assert.equal(run.runtime.timeline.all(memberId).filter(item => item.kind === 'memory_change').length, 1);
		}
		assert.equal(run.requests.length, count);
	});
}

test('连续跨模型整理重启后沿用已缩短的范围，新普通回复后才能扩大', async t => {
	const run = setup(t, { compactionModel: custom }, 200_000, 200_000);
	await run.send(42);
	const response = run.requests.length;
	run.client.reply = req => ({ output: isCompaction(req) ? prune(ids(req).slice(10, 20)) : [say('好')], usage: undefined });
	await run.optimize();
	const first = run.records()[0]!;
	assert.equal(first.status, 'completed');
	assert.equal(first.reuse?.units, 10);
	await run.restart();
	await run.optimize();
	const second = run.records()[1]!;
	assert.equal(second.status, 'completed');
	assert.deepEqual(second.reuse, first.reuse);
	assert.ok(run.requests.slice(response).every(isCompaction));
	await run.send(22);
	run.client.reply = req => ({ output: isCompaction(req) ? prune(ids(req).slice(14, 24)) : [say('好')], usage: undefined });
	await run.optimize();
	const third = run.records()[2]!;
	assert.equal(third.status, 'completed');
	assert.equal(third.reuse?.units, 14);
	assert.ok(third.reuse!.responseRequestId! > first.reuse!.responseRequestId!);
});

test('重启后同模型整理实际发送更长的原样前缀，可以扩展已发范围', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 200_000, 200_000);
	await run.send(42);
	const response = run.requests.length;
	run.client.reply = req => ({ output: prune(ids(req).slice(10, 20)), usage: undefined });
	await run.optimize();
	const first = run.records()[0]!;
	assert.equal(first.status, 'completed');
	assert.equal(first.reuse?.units, 10);
	await run.restart();
	run.config.compactionModel.enabled = false;
	run.client.reply = req => ({ output: prune(ids(req).slice(14, 24)), usage: undefined });
	await run.optimize();
	const second = run.records()[1]!;
	assert.equal(second.status, 'completed');
	assert.equal(second.reuse?.units, 14);
	assert.equal(second.reuse?.responseRequestId, first.reuse?.responseRequestId);
	assert.equal(second.reuse?.requestId, second.requests[0]?.requestId);
	assert.ok(run.requests.slice(response).every(isCompaction));
	assert.equal(run.requests.at(-1)?.model, conversation.model);
});

test('跨供应商同名模型：去掉外来加密思考，保留摘要，图片占位参与预算，后续对话仍带原来的图片和思考', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 200_000, 150_000);
	run.config.compactionModel.model = 'large';
	run.config.providers[1]!.models[0]!.model = 'large';
	run.client.reply = req => ({
		output: isCompaction(req) ? prune(ids(req).slice(0, 6)) : [
			{ type: 'reasoning', encrypted_content: 'private-replay', summary: [{ type: 'summary_text', text: '保留思考摘要' }] }, say('回复'),
		],
		usage: { inputTokens: estimate(req), cachedTokens: 0, outputTokens: 1 },
	});
	await run.send(34);
	const image = run.runtime.attachments.save('pic.png', Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
	run.runtime.timeline.appendUserInput(run.memberId, { text: '看图', attachmentIds: [image.attachmentId] });
	await run.runtime.runs.idle();
	await run.optimize();
	const compact = run.requests.at(-1)!;
	assert.equal(compact.connection.apiKey, 'cheap-key');
	assert.equal(run.records()[0]?.compactionRatio, 1);
	assert.match(JSON.stringify(compact.input), /the current model does not support images/);
	assert.match(JSON.stringify(compact.input), /保留思考摘要/);
	assert.doesNotMatch(JSON.stringify(compact.input), /encrypted_content|private-replay|input_image/);
	await run.send(1);
	const after = JSON.stringify(run.requests.at(-1)!.input);
	assert.match(after, /private-replay/);
	assert.match(after, /data:image/);
});

for (const withImage of [false, true]) {
	test(`同模型首次整理沿用对话校准，按发出的内容分段：${withImage ? '跟随对话并替换图片' : '成员单独指定'}`, async t => {
		const run = setup(t, withImage ? {} : { compactionModel: { mode: 'custom', ...conversation } });
		const model = run.config.providers[0]!.models[0]!;
		assert.ok('vision' in model);
		model.vision = !withImage;
		run.client.reply = req => ({
			output: isCompaction(req) ? prune(ids(req).slice(0, 14)) : [say('好')],
			usage: { inputTokens: estimate(req) * 2, cachedTokens: 0, outputTokens: 1 },
		});
		await run.send(30);
		if (withImage) {
			const image = run.runtime.attachments.save('pic.png', Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
			run.runtime.timeline.appendUserInput(run.memberId, { text: '看图', attachmentIds: [image.attachmentId] });
			await run.runtime.runs.idle();
		}
		await run.send(24);
		const [record] = run.records();
		const first = run.requests.find(isCompaction)!;
		assert.equal(record?.status, 'completed', record?.error ?? '');
		assert.equal(record.trigger, 'before_request');
		// 对话按完整实报加未读内容；装载检查独立应用上次观察到的低估保护。
		const ratio = 2;
		assert.equal(record.conversationCalibration?.ratio, undefined);
		assert.ok(record.contextUsage!.before.estimatedTokens < record.estimate.before * ratio);
		assert.ok(record.estimate.before < 160_000 && record.estimate.before * ratio > 160_000);
		assert.equal(record.partialTokens, estimate(first));
		assert.ok(estimate(first) * ratio <= 160_000);
		assert.ok(record.requests[0]!.inputTokens! <= 200_000);
		assert.equal(record.compactionRatio, 2);
		if (withImage) {
			assert.match(JSON.stringify(first.input), /the current model does not support images/);
			assert.doesNotMatch(JSON.stringify(first.input), /input_image/);
		}
	});
}

test('跨模型首次请求为低估留余量，拿到有效用量后用实测倍率替代初始倍率', async t => {
	const run = setup(t, { compactionModel: custom });
	await run.send(58);
	run.client.reply = req => {
		const inputTokens = Math.ceil(estimate(req) * 1.3);
		if (inputTokens > 64_000) throw new ModelError('http_400', 'context_length_exceeded', { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' });
		return { output: prune(ids(req).slice(0, 5)), usage: { inputTokens, cachedTokens: 0, outputTokens: 2 } };
	};
	await run.optimize();
	const first = run.records()[0]!;
	assert.equal(first.status, 'completed', first.error ?? '');
	assert.ok(first.partialTokens && first.partialTokens <= 64_000 * 0.64);
	assert.ok(first.compactionRatio! >= 1.3);
	await run.optimize();
	const second = run.records()[1]!;
	assert.equal(second.status, 'completed');
	assert.ok(second.partialTokens && second.partialTokens * first.compactionRatio! <= 51_200);
});

test('上游首次拒绝过长输入，重启后按被拒分段缩小，恢复后采用实际用量', async t => {
	const run = setup(t, { compactionModel: globalChoice });
	await run.send(64);
	run.client.reply = req => {
		const inputTokens = Math.ceil(estimate(req) * 1.9);
		if (inputTokens > 64_000) throw new ModelError('http_400', `This model's maximum context length is 64000 tokens. You requested ${inputTokens}.`, { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' });
		return { output: prune(ids(req).slice(0, 5)), usage: { inputTokens, cachedTokens: 0, outputTokens: 1 } };
	};
	await run.optimize();
	const rejected = run.records()[0]!;
	assert.equal(rejected.status, 'failed');
	assert.equal(rejected.compactionRatio, undefined);
	assert.deepEqual(rejected.compactionOverflow, { window: 64_000, firstEstimate: estimate(run.requests[1]!) });
	await run.restart();
	await run.optimize();
	const recovered = run.records()[1]!;
	assert.equal(recovered.status, 'completed', recovered.error ?? '');
	assert.ok(recovered.partialTokens && recovered.partialTokens <= rejected.compactionOverflow.firstEstimate * 0.8);
	assert.ok(recovered.compactionRatio! >= 1.9);
	await run.optimize();
	assert.ok(run.records()[2]!.partialTokens! * recovered.compactionRatio! <= 51_200);
	assert.deepEqual(run.requests.filter(isCompaction).map(req => req.model), ['small', 'small', 'small']);
});

test('旧倍率偏低，连续超窗逐次缩段，忽略中间的普通错误，成功后解除限制', async t => {
	const run = setup(t, { compactionModel: custom });
	await run.send(70);
	const success = (req: IModelRequest) => ({ output: prune(ids(req).slice(0, 4)), usage: { inputTokens: estimate(req), cachedTokens: 0, outputTokens: 1 } });
	run.client.reply = success;
	await run.optimize();
	assert.equal(run.records()[0]?.compactionRatio, 1);
	run.client.reply = () => { throw new ModelError('stream_error', '整理请求输入过长', { source: 'event.error', code: 'context_length_exceeded' }); };
	await run.optimize();
	const first = run.records()[1]!;
	assert.ok(first.partialTokens! > 40_960);
	assert.equal(first.requests[0]?.retries.length, 0);
	assert.equal(first.requests.length, 1);
	run.client.reply = () => { throw new ModelError('http_400', '无效的参数', false); };
	await run.optimize();
	const unrelated = run.records()[2]!;
	assert.equal(unrelated.compactionOverflow, undefined);
	assert.ok(unrelated.partialTokens! <= first.partialTokens! * 0.8);
	run.client.reply = () => { throw new ModelError('http_400', 'context_length_exceeded', { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' }); };
	await run.optimize();
	const second = run.records()[3]!;
	assert.equal(second.partialTokens, unrelated.partialTokens);
	assert.ok(second.compactionOverflow);
	run.client.reply = success;
	await run.optimize();
	const restored = run.records()[4]!;
	assert.ok(restored.partialTokens! <= second.partialTokens! * 0.8);
	assert.equal(restored.compactionRatio, 1);
	await run.optimize();
	assert.ok(run.records()[5]!.partialTokens! > restored.partialTokens!);
	assert.ok(run.requests.filter(isCompaction).every(r => !('text' in requestBody(r)) && r.model === 'small'));
});

test('整份请求超窗也会缩段，改大压缩窗口后解除限制', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 200_000, 200_000);
	await run.send(40);
	const ok = run.client.reply;
	run.client.reply = () => { throw new ModelError('http_400', 'context_length_exceeded', { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' }); };
	await run.optimize();
	assert.equal(run.records()[0]?.partialTokens, undefined);
	const initial = estimate(run.requests[1]!);
	assert.equal(run.records()[0]?.compactionOverflow?.firstEstimate, initial);
	await run.optimize();
	assert.ok(run.records()[1]!.partialTokens! <= initial * 0.8);
	run.client.reply = ok;
	run.config.providers[1]!.models[0]!.contextWindow = 210_000;
	await run.optimize();
	assert.equal(run.records()[2]?.status, 'completed');
	assert.equal(run.records()[2]?.partialTokens, undefined);
});

test('超窗后切换同名模型的供应商独立计算预算，切回来仍缩段', async t => {
	const run = setup(t, { compactionModel: globalChoice });
	await run.send(60);
	const supplier = run.config.providers[1]!;
	run.config.providers.push({ ...supplier, id: 'third', baseUrl: 'https://third.test' });
	run.client.reply = () => { throw new ModelError('http_400', 'context_length_exceeded', { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' }); };
	await run.optimize();
	const rejected = run.records()[0]!.compactionOverflow!;
	run.config.compactionModel.provider = 'third';
	run.client.reply = () => { throw new ModelError('http_401', 'Invalid key', false); };
	await run.optimize();
	assert.equal(run.records()[1]!.partialTokens, rejected.firstEstimate);
	run.config.compactionModel.provider = 'other';
	await run.optimize();
	assert.ok(run.records()[2]!.partialTokens! <= rejected.firstEstimate * 0.8);
});

test('重问超窗时有合法备选就采用首份，保留其用量，不写成整轮失败', async t => {
	const run = setup(t, { compactionModel: custom }, 100_000, 300_000);
	await run.send(22);
	let count = 0;
	run.client.reply = req => {
		if (++count === 2) throw new ModelError('http_400', 'context_length_exceeded', { source: 'sdk.http', httpStatus: 400, code: 'context_length_exceeded' });
		return { output: prune(ids(req).slice(0, 1)), usage: { inputTokens: estimate(req), cachedTokens: 0, outputTokens: 2 } };
	};
	await run.send(22);
	const [record] = run.records();
	assert.equal(record?.status, 'completed');
	assert.equal(record.requests.length, 2);
	assert.equal(record.appliedRequestId, record.requests[0]!.requestId);
	assert.equal(record.compactionRatio, 1);
	assert.equal(record.compactionOverflow, undefined);
});

test('反复超窗缩到最早一组也放不下时停止发请求，不切换模型', async t => {
	const run = setup(t, { compactionModel: custom });
	await run.send(48);
	run.client.reply = () => { throw new ModelError('http_400', 'context_window_exceeded', { source: 'sdk.http', httpStatus: 400, code: 'context_window_exceeded' }); };
	for (let i = 0; i < 12; i++) {
		await run.optimize();
		const record = run.records().at(-1)!;
		assert.equal(record.status, 'failed');
		if (record.requests.length === 0) {
			assert.match(record.error!, /最早一组.*请更换窗口更大的压缩模型/);
			assert.equal(record.compactionOverflow, undefined);
			assert.ok(i > 0);
			assert.equal(run.requests.filter(isCompaction).length, i);
			assert.ok(run.requests.filter(isCompaction).every(req => req.model === 'small'));
			return;
		}
		assert.equal(record.requests.length, 1);
	}
	assert.fail('不应反复发送无法缩小的分组');
});

test('压缩预算独立校准，重启后仍按目标模型的倍率和窗口分段，压缩的大用量不改变对话校准', async t => {
	const run = setup(t, { compactionModel: custom }, 200_000, 100_000);
	run.client.reply = req => ({
		output: isCompaction(req) ? prune(ids(req).slice(0, 3)) : [say('好')],
		usage: { inputTokens: estimate(req) * (isCompaction(req) ? 2 : 1), cachedTokens: 0, outputTokens: 2 },
	});
	await run.send(42);
	await run.optimize();
	assert.equal(run.records()[0]?.compactionRatio, 2);
	assert.equal(run.records()[0]?.contextUsage?.after?.basis, 'scaled');
	await run.restart();
	await run.optimize();
	const second = run.records()[1]!;
	assert.ok(second.partialTokens && second.partialTokens * 2 <= 80_000);
	assert.equal(second.contextUsage?.after?.basis, 'scaled');
	assert.equal(second.compactionRatio, 2);
});

test('对话窗口较小，宽窗口压缩模型仍按对话窗口判断低压缩并重问，回退只采用第一份用量', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 100_000, 300_000);
	let count = 0;
	run.client.reply = req => isCompaction(req) ? {
		output: ++count === 1 ? prune(ids(req).slice(0, 1)) : [say('无效')],
		usage: { inputTokens: estimate(req) * count, cachedTokens: 0, outputTokens: 5 },
	} : { output: [say('好')], usage: undefined };
	await run.send(22);
	await run.send(22);
	const [record] = run.records();
	assert.equal(record?.requests.length, 2);
	assert.ok(record.lowReduction && record.lowReduction.afterPercent >= 60);
	assert.equal(record.appliedRequestId, record.requests[0]?.requestId);
	assert.equal(record.compactionRatio, 1);
	assert.equal(record.conversationCalibration?.ratio, undefined);
});

test('同模型单独降低强度时保留缓存前缀，压缩用量独立，后续对话仍按原强度', async t => {
	const run = setup(t, { compactionModel: { mode: 'custom', ...conversation, reasoning: 'low' } });
	run.config.compactionModel.enabled = false;
	run.client.reply = req => ({
		output: isCompaction(req) ? prune(ids(req).slice(0, 5)) : [{ type: 'reasoning', encrypted_content: 'same-model' }, say('好')],
		usage: { inputTokens: estimate(req) * (isCompaction(req) ? 2 : 1), cachedTokens: 0, outputTokens: 2 },
	});
	await run.send(40);
	await run.optimize();
	const [chat, compact] = run.requests;
	assert.ok(chat && compact);
	assert.equal(compact.reasoningEffort, 'low');
	assert.equal(compact.model, chat.model);
	assert.equal(compact.promptCacheKey, chat.promptCacheKey);
	assert.deepEqual(compact.input.slice(0, chat.input.length), chat.input);
	assert.match(JSON.stringify(compact.input), /same-model/);
	assert.equal(run.records()[0]?.contextUsage?.after?.basis, 'scaled');
	assert.equal(run.records()[0]?.compactionRatio, 2);
	await run.send(1);
	assert.equal(run.requests.at(-1)!.reasoningEffort, 'high');
});

test('跟随对话的整理用成员的实际思考强度：成员没设置时用默认思考强度', async t => {
	const run = setup(t, {});
	run.config.defaultReasoning = 'medium';
	const other = addAi(run.runtime, '小安');
	run.runtime.runs.pause(other.memberId);
	for (let i = 0; i < 40; i++) run.runtime.timeline.appendUserInput(other.memberId, { text: `第${i}条 ${'讨论'.repeat(1000)}` });
	run.runtime.runs.resume(other.memberId);
	await run.runtime.runs.idle();
	assert.equal(run.requests.at(-1)!.reasoningEffort, 'medium');
	run.runtime.runs.optimize(other.memberId);
	await run.runtime.runs.idle();
	const compact = run.requests.at(-1)!;
	assert.ok(isCompaction(compact));
	assert.equal(compact.reasoningEffort, 'medium');
});

test('默认思考强度不作用于专用压缩模型，跟随对话时成员自己的思考强度优先', async t => {
	const run = setup(t, { compactionModel: custom });
	run.config.defaultReasoning = 'medium';
	await run.send(40);
	await run.optimize();
	const dedicated = run.requests.at(-1)!;
	assert.ok(isCompaction(dedicated));
	assert.equal(dedicated.reasoningEffort, null);
	assert.equal(run.requests[0]!.reasoningEffort, 'high');

	const own = addAi(run.runtime, '小安', { reasoning: 'low' });
	run.runtime.runs.pause(own.memberId);
	for (let i = 0; i < 40; i++) run.runtime.timeline.appendUserInput(own.memberId, { text: `第${i}条 ${'讨论'.repeat(1000)}` });
	run.runtime.runs.resume(own.memberId);
	await run.runtime.runs.idle();
	assert.equal(run.requests.at(-1)!.reasoningEffort, 'low');
	run.runtime.runs.optimize(own.memberId);
	await run.runtime.runs.idle();
	const follow = run.requests.at(-1)!;
	assert.ok(isCompaction(follow));
	assert.equal(follow.reasoningEffort, 'low');
});

test('默认思考强度不作用于全局专用压缩模型', async t => {
	const run = setup(t, { compactionModel: globalChoice });
	run.config.defaultReasoning = 'medium';
	const config: { compactionModel: { enabled: boolean; provider: string; model: string; reasoning?: string } } = run.config;
	config.compactionModel = { enabled: true, ...cheap };
	await run.send(40);
	await run.optimize();
	const compact = run.requests.at(-1)!;
	assert.ok(isCompaction(compact));
	assert.equal(compact.reasoningEffort, null);
	assert.equal(compact.connection.apiKey, 'cheap-key');
	assert.equal(run.records()[0]?.compactionModel?.source, 'global');
	assert.equal(run.requests[0]!.reasoningEffort, 'high');
});

test('跨窗口重问：压缩模型的 5% 限制决定是否回放，报告已占满压缩窗口时不再请求', async t => {
	const run = setup(t, { compactionModel: custom }, 200_000, 64_000);
	await run.send(44);
	let count = 0;
	run.client.reply = req => ({
		output: ++count === 2 ? prune(ids(req).slice(0, 5)) : [say('x'.repeat(16_000))],
		usage: { inputTokens: count === 3 ? 64_000 : estimate(req), cachedTokens: 0, outputTokens: 3 },
	});
	await run.optimize();
	assert.equal(run.records()[0]?.requests[0]?.retryMode, 'feedback_only');
	assert.doesNotMatch(JSON.stringify(run.requests.at(-1)!.input), /x{100}/);
	await run.optimize();
	const second = run.records()[1]!;
	assert.equal(second.status, 'failed');
	assert.equal(second.requests.length, 1);
	assert.match(second.error!, /压缩模型上下文窗口/);
	assert.equal(count, 3);
});

test('全局专用模型的字段有误时，普通对话和成员单独指定仍可用，跟随全局时明确拒绝', async t => {
	const run = setup(t, { compactionModel: custom });
	run.config.compactionModel.reasoning = 'oops';
	assert.match(run.runtime.models.list().error!, /compactionModel.reasoning/);
	await run.send(46);
	await run.optimize();
	assert.equal(run.records()[0]?.status, 'completed');
	run.runtime.memberFolders.update(run.memberId, { definition: { compactionModel: globalChoice } });
	await run.optimize();
	assert.equal(run.records()[1]?.status, 'failed');
	assert.match(run.records()[1]!.error!, /compactionModel.reasoning/);
	assert.deepEqual(run.requests.map(r => r.model), ['large', 'small']);
});

test('自动整理期间修改对话模型和压缩设置，同轮重问沿用快照，后续对话使用最新选择', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 100_000, 120_000);
	await run.send(22);
	let asked = 0;
	run.client.reply = req => {
		if (!isCompaction(req)) return { output: [say('继续回复')], usage: undefined };
		if (++asked === 1) {
			run.runtime.memberFolders.update(run.memberId, { definition: { model: { provider: 'other', name: 'small' }, reasoning: 'medium' } });
			return { output: [say('无效')], usage: undefined };
		}
		return { output: prune(ids(req).slice(0, 10)), usage: undefined };
	};
	await run.send(22);
	assert.deepEqual(run.requests.map(req => [req.model, req.reasoningEffort, isCompaction(req)]), [
		['large', 'high', false], ['small', 'low', true], ['small', 'low', true], ['small', 'medium', false],
	]);
	assert.equal(run.runtime.runs.contextUsage(run.memberId).contextWindow, 120_000);
});


test('整理失败原记录保留上游报告，运行统计和看板排除失败用量', async t => {
	const run = setup(t, { compactionModel: globalChoice });
	await run.send(34);
	await run.send(24);
	run.client.reply = () => { throw new ModelError('response_failed', '合成输入超限',
		{ source: 'response.failed', code: 'context_length_exceeded' }, { inputTokens: 1234, cachedTokens: 12, cacheWriteTokens: 1000, cacheWrite30mTokens: 1000 }); };
	await run.optimize();
	const [card] = run.records();
	assert.equal(card?.status, 'failed');
	assert.deepEqual(card?.requests.map(request => [request.inputTokens, request.cachedTokens, request.outputTokens]), [[1234, 12, null]]);
	const [last] = run.runtime.runs.list(run.memberId);
	assert.deepEqual([last?.successfulRequests, last?.inputReports, last?.cachedReports, last?.outputReports], [0, 0, 0, 0]);
	const [detail] = readRunDiagnostics(run.runtime.db, run.memberId, last!.runId, { display: true }).requests;
	assert.deepEqual([detail?.cacheWriteTokens, detail?.cacheWrite30mTokens, detail?.plainInputTokens], [1000, 1000, 222]);
	const { totals } = run.runtime.runs.usageOverview({ range: 'all', timeZone: 'UTC' });
	assert.equal(totals.inputTokens, 0);
	assert.equal(totals.cacheWriteTokens, undefined);
	assert.equal(last?.cacheWriteReports, undefined);
});

test('整理缓存对比使用最近一次成功回复，写入量与诊断随方案保留，响应 ID 不写入时间线或跨重启沿用', async t => {
	const run = setup(t, {});
	let i = 0;
	run.client.reply = req => isCompaction(req) ? {
		output: prune(ids(req).slice(0, 4)), usage: { inputTokens: 80000, cachedTokens: 70000, cacheWriteTokens: 8000, cacheWrite30mTokens: 6000, cacheWrite12hTokens: 2000 },
		cacheDiagnostic: { type: 'cache_miss', reason: 'text_format_changed', missedTokens: 540, reusableTokens: 70540 },
	} : { output: [say('好')], usage: undefined, supportsCacheComparison: true, responseId: `resp_private_${++i}` };
	await run.send(34);
	await run.send(18);
	await run.optimize();
	assert.deepEqual(run.requests.map(r => r.comparisonResponseId), [undefined, undefined, 'resp_private_2']);
	const [record] = run.records();
	const req = record!.requests[0]!;
	assert.deepEqual(req.cacheDiagnostic, { type: 'cache_miss', reason: 'text_format_changed', missedTokens: 540, reusableTokens: 70540 });
	assert.deepEqual([req.cacheWriteTokens, req.cacheWrite30mTokens, req.cacheWrite12hTokens, req.plainInputTokens], [8000, 6000, 2000, 2000]);
	assert.doesNotMatch(JSON.stringify(run.runtime.timeline.all(run.memberId)), /resp_private/);
	await run.restart();
	assert.deepEqual(run.records()[0]?.requests[0]?.cacheDiagnostic, req.cacheDiagnostic);
	assert.equal(run.runtime.runs.usage().plainInputTokens, 2000);
	await run.optimize();
	assert.equal(run.requests.length, 4);
	assert.equal(run.requests.at(-1)?.comparisonResponseId, undefined);
});

test('不支持比较参数只去掉诊断重试一次，后续请求不重复探测', async t => {
	const run = setup(t, {});
	run.client.reply = req => {
		if (!isCompaction(req)) return { output: [say('好')], usage: undefined, responseId: 'resp_a', supportsCacheComparison: true };
		if (req.comparisonResponseId) throw new ModelError('http_400', '拒绝诊断', { source: 'sdk.http', httpStatus: 400, parameter: 'prompt_cache_options' });
		return { output: prune(ids(req).slice(0, 4)), usage: { cacheWriteTokens: 0 } };
	};
	await run.send(54);
	await run.optimize();
	assert.equal(run.records()[0]?.status, 'completed');
	assert.equal(run.records()[0]?.requests[0]?.cacheDiagnostic?.type, 'unsupported');
	assert.equal(run.records()[0]?.requests[0]?.automaticRetries, 1);
	assert.deepEqual(run.requests.map(r => r.comparisonResponseId), [undefined, 'resp_a', undefined]);
	const { comparisonResponseId: _, ...withoutComparison } = run.requests[1]!;
	assert.deepEqual(run.requests[2], withoutComparison);
	await run.optimize();
	assert.equal(run.requests.length, 4);
	assert.equal(run.requests.at(-1)?.comparisonResponseId, undefined);
	assert.equal(run.runtime.runs.usage().cacheWriteReports, 2);
});

test('已实报的完整回放在重启、窗口调整后保持；切换再切回、凭据变化都丢弃旧依据', async t => {
	const run = setup(t, {});
	const preview = () => run.runtime.runs.contextPreview(run.memberId);
	run.client.reply = () => ({ output: [say('回放正文')], usage: { inputTokens: 35_678, outputTokens: 27 } });
	await run.send(1);
	assert.equal((await preview()).calibratedTokens, 35_705);
	const stored = run.runtime.db.get<{ proof: string }>('SELECT input_anchor_json proof FROM member_states WHERE member_id = ?', run.memberId)!.proof;
	assert.doesNotMatch(stored, /回放正文|main-key|main\.test|讨论/);
	await run.restart();
	assert.equal((await preview()).calibrationBasis, 'record');
	assert.equal((await preview()).calibratedTokens, 35_705);
	run.config.providers[0]!.models[0]!.contextWindow = 120_000;
	run.runtime.events.emit({ type: 'models.changed' });
	assert.equal((await preview()).calibratedTokens, 35_705);
	run.config.defaultModel = cheap;
	run.runtime.events.emit({ type: 'models.changed' });
	run.config.defaultModel = conversation;
	run.runtime.events.emit({ type: 'models.changed' });
	assert.equal((await preview()).calibrationBasis, 'estimate');
	await run.send(1);
	assert.equal((await preview()).calibrationBasis, 'anchor');
	run.config.providers[0]!.apiKey = 'updated';
	run.runtime.events.emit({ type: 'models.changed' });
	assert.equal((await preview()).calibrationBasis, 'estimate');
	await run.send(1);
	run.runtime.memberFolders.setModel(run.memberId, { provider: 'other', name: 'small' }, 'high');
	run.runtime.memberFolders.setModel(run.memberId, { provider: 'main', name: 'large' }, 'high');
	assert.equal((await preview()).calibrationBasis, 'estimate');
});

test('切换期间迟到的普通实报只入用量，不成为切回后的锚点', async t => {
	const run = setup(t, {});
	run.client.reply = () => {
		for (const model of [cheap, conversation]) {
			run.config.defaultModel = model;
			run.runtime.events.emit({ type: 'models.changed' });
		}
		return { output: [], usage: { inputTokens: 77_777 } };
	};
	await run.send(1);
	assert.equal(run.runtime.runs.list(run.memberId)[0]!.inputTokens, 77_777);
	assert.equal((await run.runtime.runs.contextPreview(run.memberId)).calibrationBasis, 'estimate');
});

test('紧凑输入锚、生成思考明细、历史输出与最新输出都只替代一次；重启后保持一致', async t => {
	const run = setup(t, {}, 512_000);
	const reasoning = { type: 'reasoning', encrypted_content: 'z'.repeat(80000), summary: [] };
	run.client.reply = req => isCompaction(req)
		? { output: prune(ids(req).slice(0, 12)), usage: { inputTokens: 100000, outputTokens: 200, reasoningTokens: 50 } }
		: { output: [reasoning, say('已完成')], usage: { inputTokens: 99000, outputTokens: 110, reasoningTokens: 0 } };
	await run.send(40);
	await run.send(20);
	const { memberId } = run;
	const proof = () => run.runtime.db.get<{ json: string }>('SELECT input_anchor_json json FROM member_states WHERE member_id = ?', memberId)!.json;
	assert.ok(proof().length < 1024);
	assert.doesNotMatch(proof(), /讨论|已完成|zzz|main-key|main\.test/);
	const preview = () => run.runtime.runs.contextPreview(memberId);
	assert.equal((await preview()).calibratedTokens, 99110);
	await run.optimize();
	const card = run.records().at(-1)!;
	assert.equal(card.status, 'completed');
	assert.equal(card.requests[0]?.reasoningTokens, 50);
	assert.deepEqual(run.runtime.db.all<{ r: number }>('SELECT reasoning_tokens r FROM model_requests ORDER BY request_id').map(z => z.r), [0, 0, 50]);
	assert.equal(run.runtime.runs.usage().outputTokens, 420);
	const after = await preview();
	assert.equal(after.calibrationBasis, 'scaled');
	assert.equal(after.calibratedTokens, card.contextUsage!.after!.estimatedTokens);
	assert.deepEqual(after.items.filter(item => item.kind === 'thinking').map(item => item.tokens), [0, 0]);
	assert.equal(after.totalTokens, after.toolsTokens + after.items.reduce((n, item) => n + item.tokens, 0));
	assert.ok(proof().length < 1024);
	await run.restart();
	assert.equal((await preview()).calibratedTokens, after.calibratedTokens);
	run.runtime.db.run('UPDATE model_requests SET replay_proof = NULL WHERE request_id = 1');
	const withoutProof = await preview();
	// 完整输出证明失效不使思考明细失效；该组回到正文估算，而不是密文长度或 110 的总输出。
	assert.equal(withoutProof.totalTokens, after.totalTokens);
	assert.equal(withoutProof.calibratedTokens, after.calibratedTokens + estimateTokens([say('已完成')]) - 110);
});

for (const details of [true, false]) test(`切换模型整理再切回，按原请求${details ? '思考实报' : '总输出余量'}计整组密文；不依赖整包锚、旧估算版本或凭据`, async t => {
	const run = setup(t, {}, 128_000, 160_000);
	const { memberId } = run;
	const preview = () => run.runtime.runs.contextPreview(memberId);
	const select = (ref: typeof conversation) => run.runtime.memberFolders.setModel(memberId, { provider: ref.provider, name: ref.model }, 'high');
	const thought = { type: 'reasoning', encrypted_content: 's'.repeat(600_000), summary: [{ type: 'summary_text', text: 'abcd' }] };
	run.client.reply = req => isCompaction(req)
		? { output: [say(JSON.stringify({ ops: [{ op: 'summarize', ids: ids(req).slice(0, 8), summary: '前文' }], memory: [] }))], usage: undefined }
		: { output: [thought, thought, say('回复')], usage: { inputTokens: 68_000, outputTokens: 470, reasoningTokens: details ? 432 : undefined } };
	await run.send(40);
	assert.equal((await preview()).calibratedTokens, 68_470);
	select(cheap);
	const foreign = await preview();
	assert.deepEqual(foreign.items.filter(i => i.kind === 'thinking').map(i => i.tokens), [1, 1]);
	assert.doesNotMatch(JSON.stringify(foreign.items), /encrypted_content/);
	await run.optimize();
	assert.equal(run.records()[0]?.status, 'completed');
	assert.equal(run.requests.filter(isCompaction).length, 1);
	const after = await preview();
	assert.equal(after.items.filter(i => i.kind === 'summary').length, 1);
	run.runtime.db.run(`UPDATE model_requests SET estimate_version = ?, replay_proof = NULL WHERE kind = 'response'`, ESTIMATE_VERSION - 1);
	run.config.providers[0]!.apiKey = 'changed';
	select(conversation);
	const thinking = details ? 432 : 470 - estimateTokens([say('回复')]);
	const expected = after.totalTokens - 2 + thinking;
	for (const restart of [false, true]) {
		if (restart) await run.restart();
		assert.equal(run.runtime.runs.contextUsage(memberId).usedTokens, expected);
		const current = await preview();
		assert.equal(current.calibrationBasis, 'estimate');
		assert.equal(current.totalTokens, expected);
		assert.equal(current.calibratedTokens, expected);
		assert.deepEqual(current.items.filter(i => i.kind === 'thinking').map(i => i.tokens), [0, thinking]);
	}
	await run.send(1);
	assert.equal(run.requests.length, 3);
	const next = run.requests.at(-1)!;
	assert.equal(isCompaction(next), false);
	assert.deepEqual(next.input.filter(i => 'encrypted_content' in i), [thought, thought]);
	const actual = run.runtime.db.get<{ raw: number; budget: number; predicted: number }>(`SELECT estimated_input_tokens raw,
		input_budget_tokens budget, predicted_input_tokens predicted FROM model_requests ORDER BY request_id DESC LIMIT 1`)!;
	assert.equal(actual.raw, estimateTokens([...next.tools, ...next.input.filter(i => !('encrypted_content' in i))]) + thinking);
	assert.equal(actual.budget, actual.raw);
	assert.equal(actual.predicted, actual.raw);
});

for (const details of [true, false]) test(`混合历史：专用整理和重问只对自身密文用${details ? '思考实报' : '总输出余量'}，每组只计一次`, async t => {
	const run = setup(t, {}, 180_000, 180_000);
	const { memberId } = run;
	const think = (text: string) => ({ type: 'reasoning', encrypted_content: text.repeat(200_000), summary: [{ type: 'summary_text', text: 'abcd' }] });
	let attempt = 0;
	run.client.reply = req => {
		if (!isCompaction(req)) return { output: [think(req.model === 'large' ? 'A' : 'B'), say('好')], usage: { outputTokens: 190, reasoningTokens: details ? (req.model === 'large' ? 115 : 170) : undefined } };
		return ++attempt === 1 ? { output: [think('C'), think('D'), say('bad')], usage: { inputTokens: 76_000, outputTokens: 200, reasoningTokens: details ? 151 : undefined } }
			: { output: prune(ids(req).slice(0, 6)), usage: undefined };
	};
	await run.send(20);
	run.runtime.memberFolders.setModel(memberId, { provider: cheap.provider, name: cheap.model }, 'high');
	await run.send(20);
	run.runtime.memberFolders.update(memberId, { definition: { model: { provider: conversation.provider, name: conversation.model }, compactionModel: custom } });
	await run.optimize();
	const record = run.records()[0]!;
	assert.equal(record.status, 'completed');
	assert.equal(record.requests[0]?.retryMode, 'full');
	const [first, second] = run.requests.filter(isCompaction);
	const base = (req: IModelRequest) => estimateTokens([...req.tools, ...req.input.filter(v => !('encrypted_content' in v))]);
	assert.equal(first!.model, cheap.model);
	assert.deepEqual(first!.input.filter(v => 'encrypted_content' in v), [think('B')]);
	assert.deepEqual(second!.input.filter(v => 'encrypted_content' in v), [think('B'), think('C'), think('D')]);
	const raw = run.runtime.db.all<{ raw: number }>(`SELECT estimated_input_tokens raw FROM model_requests WHERE kind='optimization' ORDER BY request_id`);
	const historical = details ? 170 : 190 - estimateTokens([say('好')]);
	const retry = details ? 151 : 200 - estimateTokens([say('bad')]);
	assert.deepEqual(raw.map(r => r.raw), [base(first!) + historical, base(second!) + historical + retry]);
	assert.equal(record.requests[1]?.predictedInputTokens, 76_000 + base(second!) - base(first!) + retry);
	assert.equal(record.requests[0]?.reasoningTokens, details ? 151 : undefined);
});

test('切到从未使用过的小窗口模型，没有任何实报也能自动分段整理再回复', async t => {
	const run = setup(t, {}, 256_000, 64_000);
	const { runtime, memberId } = run;
	run.client.reply = req => {
		if (isCompaction(req)) return { output: prune(ids(req).slice(0, 18)), usage: undefined };
		return { output: req.model === conversation.model ? [{ type: 'reasoning', encrypted_content: 'r'.repeat(160_000) }, say('旧回复')] : [say('新回复')], usage: undefined };
	};
	await run.send(52);
	assert.equal(run.requests.length, 1);
	assert.deepEqual((await runtime.runs.contextPreview(memberId)).items.filter(i => i.kind === 'thinking').map(i => i.tokens), [2487]);
	runtime.memberFolders.setModel(memberId, { provider: cheap.provider, name: cheap.model }, 'high');
	assert.equal((await runtime.runs.contextPreview(memberId)).items.some(i => i.kind === 'thinking'), false);
	await run.send(1);
	const [first] = run.records();
	assert.equal(first?.trigger, 'before_request');
	assert.equal(first.status, 'completed');
	assert.ok(first.partialTokens && first.partialTokens <= 64_000 * 0.8);
	assert.equal(first.contextUsage?.before.basis, 'estimate');
	assert.ok(run.requests.slice(1).every(req => req.model === cheap.model && !req.input.some(x => 'encrypted_content' in x)));
	assert.equal(isCompaction(run.requests.at(-1)!), false);
	assert.equal(runtime.runs.stopReason(memberId), undefined);
});

test('缺明细时用总输出，实报零优先；无总量、矛盾、组不完整和失败逐项兜底', async t => {
	const run = setup(t, {});
	const { runtime, memberId } = run;
	const thought = { type: 'reasoning', encrypted_content: 'x'.repeat(4000) };
	run.client.reply = () => ({ output: [thought, thought, say('好')], usage: { outputTokens: 500 } });
	await run.send(1);
	const chunks = async () => (await runtime.runs.contextPreview(memberId)).items.filter(i => i.kind === 'thinking').map(i => i.tokens);
	assert.deepEqual(await chunks(), [0, 495]);
	assert.equal(runtime.db.get<{ r: number | null }>('SELECT reasoning_tokens r FROM model_requests')!.r, null);
	for (const [amount, total, expected] of [[0, 500, [0, 0]], [501, 500, [49, 49]], [120, 500, [0, 120]],
		[null, 120, [0, 115]], [null, 1, [0, 0]], [null, 0, [49, 49]], [null, null, [49, 49]], [null, 500, [0, 495]]] as const) {
		runtime.db.run('UPDATE model_requests SET reasoning_tokens = ?, output_tokens = ?', amount, total);
		assert.deepEqual(await chunks(), expected);
	}
	runtime.db.run(`UPDATE model_requests SET status = 'failed'`);
	assert.deepEqual(await chunks(), [49, 49]);
	runtime.db.run(`UPDATE model_requests SET status = 'completed'`);
	const output = runtime.timeline.all(memberId).filter(i => i.kind === 'model_output');
	runtime.timeline.setContextState(memberId, [output[0]!.itemId], 'pruned', null);
	assert.deepEqual(await chunks(), [49]);
	runtime.db.run('UPDATE model_requests SET reasoning_tokens = 120');
	assert.deepEqual(await chunks(), [49]);
});

test('思考明细大于总输出时仍记实报，不能替代尾部，缺报不回填', async t => {
	const run = setup(t, {});
	run.client.reply = () => ({ output: [say('x'.repeat(4000))], usage: { inputTokens: 30000, outputTokens: 1, reasoningTokens: 5 } });
	await run.send(1);
	const preview = await run.runtime.runs.contextPreview(run.memberId);
	assert.equal(preview.calibratedTokens, 31004);
	assert.equal(run.runtime.db.get<{ n: number }>('SELECT reasoning_tokens n FROM model_requests')!.n, 5);
	run.client.reply = () => ({ output: [], usage: undefined });
	await run.send(1);
	assert.equal(run.runtime.db.get<{ n: number | null }>('SELECT reasoning_tokens n FROM model_requests ORDER BY request_id DESC LIMIT 1')!.n, null);
});


for (const added of [150000, 300000]) test(`独立假模型：330K 实报加 ${added} 静默输入，先治理未读再分段，保护原文`, async t => {
	const run = setup(t, {}, 500000);
	const { runtime, memberId } = run;
	const { runs, timeline } = runtime;
	let replies = 0;
	run.client.reply = req => {
		if (!isCompaction(req)) return { output: [], usage: { inputTokens: ++replies === 1 ? 330000 : 280000 } };
		// 实际送达的合成文本每 4 字节 1 个，固定开销另给 14K。只删除第一批已读消息。
		const numbers = ids(req);
		const cost = 14000 + numbers.filter(n => n <= 160).length * 2000 + numbers.filter(n => n > 160).length * 15000;
		assert.ok(cost < 500000);
		return { output: prune(numbers.filter(n => n <= 130)), usage: { inputTokens: cost, outputTokens: 200, reasoningTokens: 0 } };
	};
	// 第一批不超过治理线。先在大窗口建立锚，再只改窗口。
	run.config.providers[0]!.models[0]!.contextWindow = 1000000;
	runs.pause(memberId);
	for (let i = 0; i < 160; i++) timeline.appendUserInput(memberId, { text: 'a'.repeat(8000) });
	runs.resume(memberId);
	await runs.idle();
	run.config.providers[0]!.models[0]!.contextWindow = 500000;
	runtime.events.emit({ type: 'models.changed' });
	runs.pause(memberId);
	assert.equal(runs.contextUsage(memberId).usedTokens, 330000);
	for (let i = 0; i < added / 15000; i++) timeline.appendExternalEvent(memberId, { source: 'test', meta: {}, text: 'b'.repeat(60000) }, false);
	const hot = runs.contextUsage(memberId);
	assert.ok(Math.abs(hot.usedTokens - 330000 - added) < 1500);
	assert.equal((await runs.contextPreview(memberId)).calibratedTokens, hot.usedTokens);
	runs.resume(memberId);
	await runs.idle();
	const record = run.records()[0]!;
	assert.equal(record.status, 'completed');
	assert.equal(record.trigger, 'before_request');
	assert.ok(record.partialTokens && record.requests[0]!.inputBudgetTokens! <= 400000);
	assert.equal(!!timeline.all(memberId).find(item => item.kind === 'omission'), added === 300000);
	const all = timeline.all(memberId).filter(item => item.kind === 'external_event');
	assert.equal(all.length, added / 15000);
	assert.ok(all.every(item => item.external.text.length === 60000 && ['omitted','visible'].includes(item.contextState)));
	assert.equal(run.records().length, 1);
	assert.equal(replies, 2);
	assert.equal(runs.stopReason(memberId), undefined);
	await run.restart();
	assert.equal(replies, 2);
});

test('无图长思考：三笔约 30 万的普通实报，重启后整包首问与纠错都不重复计已覆盖内容', async t => {
	const run = setup(t, {}, 512000);
	let count = 0;
	run.client.reply = req => {
		if (isCompaction(req)) {
			const first = run.requests.filter(isCompaction).length === 1;
			return { output: first ? [say('无效')] : prune(ids(req).slice(0, 25)),
				usage: { inputTokens: first ? 311900 : 312100, outputTokens: first ? 10 : 200, reasoningTokens: 0 } };
		}
		return { output: [{ type: 'reasoning', encrypted_content: 'r'.repeat(640000) }, say('完成')],
			usage: { inputTokens: [290000,300000,310000][count++]!, outputTokens: 17, reasoningTokens: 12 } };
	};
	for (const actual of [290000,300000,310000]) {
		// 初始历史占约 215K；后续只追加约 9K，回放思考不重复计入实报。
		await run.send(count === 0 ? 135 : 6);
		assert.equal(run.runtime.runs.contextUsage(run.memberId).usedTokens, actual + 17);
		await run.restart();
		assert.equal((await run.runtime.runs.contextPreview(run.memberId)).calibratedTokens, actual + 17);
	}
	assert.equal(run.records().length, 0);
	await run.optimize();
	const card = run.records()[0]!;
	assert.equal(card.status, 'completed');
	assert.equal(card.partialTokens, undefined);
	assert.equal(card.requests.length, 2);
	for (const request of card.requests) {
		assert.ok(Math.abs(request.predictedInputTokens! - request.inputTokens!) < 10000, `${request.predictedInputTokens} / ${request.inputTokens}`);
		assert.ok(request.inputBudgetTokens! <= request.target!.window);
		assert.equal(request.reasoningTokens, 0);
	}
	assert.equal(card.appliedRequestId, card.requests[1]!.requestId);
});


test('总输出小于正文估算时，反推归零，硬窗口仍保留正文原估算', async t => {
	const run = setup(t, {}, 50_000);
	const { runtime, memberId } = run;
	run.client.reply = () => ({ output: [{ type: 'reasoning', encrypted_content: 'r'.repeat(864_000) }, say('a'.repeat(108_000))],
		usage: { inputTokens: 4_000, outputTokens: 10 } });
	await run.send(1);
	const preview = await runtime.runs.contextPreview(memberId);
	assert.equal(preview.calibratedTokens, 4_010);
	assert.deepEqual(preview.items.filter(i => i.kind === 'thinking').map(i => i.tokens), [0]);
	runtime.timeline.appendExternalEvent(memberId, { source: 'test', meta: {}, text: 'b'.repeat(80_000) }, true);
	await runtime.runs.idle();
	assert.equal(run.requests.length, 1);
	assert.equal(run.records().length, 0);
	assert.match(runtime.runs.stopReason(memberId)!.error, /安全检查需要.*超过对话模型上限 50000/);
});

test('未覆盖的新回放会超过硬窗口，不能只凭较小的生成量放行；无可整理组就停止', async t => {
	const run = setup(t, {}, 500000);
	const { runtime, memberId } = run;
	// 明文思考仍按回放内容估算，即使生成思考实报为零也不能抹去这一段。
	run.client.reply = () => ({ output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'r'.repeat(260000 * 4) }] }, say('a'.repeat(40000))],
		usage: { inputTokens: 40000, outputTokens: 10000, reasoningTokens: 0 } });
	await run.send(1);
	runtime.timeline.appendExternalEvent(memberId, { source: 'test', meta: {}, text: 'b'.repeat(800000) }, true);
	await runtime.runs.idle();
	assert.equal(run.requests.length, 1);
	assert.equal(run.records().length, 0);
	assert.match(runtime.runs.stopReason(memberId)!.error, /安全检查需要.*超过对话模型上限 500000/);
	assert.ok(Math.abs(runtime.runs.contextUsage(memberId).usedTokens - 250000) < 100);
});

test('连续缺报仍复用最后的完整锚；被篡改的输出证据仅停用该组，损坏的整包证明独立重算', async t => {
	const run = setup(t, {}, 512000);
	const { memberId } = run;
	run.client.reply = () => ({ output: [say('a'.repeat(4000))], usage: { inputTokens: 300000, outputTokens: 7 } });
	await run.send(1);
	run.client.reply = () => ({ output: [say('b'.repeat(4000))], usage: undefined });
	for (let i = 0; i < 4; i++) await run.send(1);
	const usage = () => run.runtime.runs.contextPreview(memberId);
	const before = await usage();
	assert.ok(Math.abs(before.calibratedTokens - 310000) < 500);
	await run.restart();
	assert.equal((await usage()).calibratedTokens, before.calibratedTokens);
	run.runtime.db.run('UPDATE model_requests SET replay_proof = NULL WHERE request_id = 1');
	assert.equal((await usage()).calibratedTokens, before.calibratedTokens + 1004 - 7);
	run.runtime.db.run('UPDATE member_states SET input_anchor_json = ? WHERE member_id = ?', '{}', memberId);
	const after = await usage();
	assert.equal(after.calibrationBasis, 'estimate');
	assert.equal(after.calibratedTokens, after.totalTokens);
});

for (const when of ['读取前删除', '读取前替换', '读取后删除', '读取后替换']) test(`普通图片快照：${when}，按本次实际内容计量，下一次重新读取`, async t => {
	const run = setup(t, {});
	const { runtime, memberId } = run;
	const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
	const replacement = Buffer.concat([png, Buffer.from('changed')]);
	replacement.writeUInt32BE(640, 16);
	replacement.writeUInt32BE(320, 20);
	const attachment = runtime.attachments.save('pic.png', png);
	const materialize = runtime.resources.materialize.bind(runtime.resources);
	const before = when.includes('前');
	const remove = when.includes('删除');
	const change = () => remove ? rmSync(attachment.path) : writeFileSync(attachment.path, replacement);
	const { optimizer } = runtime.runs as unknown as { optimizer: Optimizer };
	const project = t.mock.method(optimizer.estimates, 'project');
	let projections = 0;
	runtime.resources.materialize = (...args) => {
		if (before) change();
		const input = materialize(...args);
		if (!before) change();
		runtime.resources.materialize = materialize;
		return input;
	};
	run.client.reply = () => { projections ||= project.mock.callCount(); return { output: [say('OK')], usage: undefined }; };
	runtime.timeline.appendUserInput(memberId, { text: '看图', attachmentIds: [attachment.attachmentId] });
	await runtime.runs.idle();
	assert.equal(projections, before ? 2 : 1);
	await run.send(1);
	assert.equal(run.requests.length, 2);
	const rows = runtime.db.all<{ raw: number; predicted: number; budget: number; bytes: number }>(
		'SELECT estimated_input_tokens raw, predicted_input_tokens predicted, input_budget_tokens budget, image_base64_bytes bytes FROM model_requests ORDER BY request_id');
	for (const [i, req] of run.requests.entries()) {
		const current = !before && !i ? png : remove ? undefined : replacement;
		assert.ok(JSON.stringify(req.input).includes(current?.toString('base64') ?? 'Image unavailable'));
		const n = estimate(req);
		const { raw, predicted, budget, bytes } = rows[i]!;
		assert.deepEqual([raw, predicted, budget, bytes], [n, n, n, current?.toString('base64').length ?? 0]);
	}
});

test('图片在整理首问物化时替换：按实际图计量，full 只构造一次，原输入后接思考、正文、调用、占位和纠错', async t => {
	const run = setup(t, {});
	const { runtime, memberId } = run;
	const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
	const replacement = Buffer.concat([png, Buffer.from('changed')]);
	replacement.writeUInt32BE(640, 16);
	const image = runtime.attachments.save('pic.png', png);
	runtime.timeline.appendUserInput(memberId, { text: '看图', attachmentIds: [image.attachmentId] });
	await runtime.runs.idle();
	await run.send(40);
	const { optimizer } = runtime.runs as unknown as { optimizer: Optimizer };
	const retries = t.mock.method(optimizer, 'retryInput');
	const materialize = runtime.resources.materialize.bind(runtime.resources);
	runtime.resources.materialize = (...args) => {
		writeFileSync(image.path, replacement);
		runtime.resources.materialize = materialize;
		return materialize(...args);
	};
	const output = [{ type: 'reasoning', encrypted_content: 'A'.repeat(3000) }, say('bad'),
		{ type: 'function_call', name: 'shell', arguments: '{}', call_id: 'abc' }];
	let attempt = 0;
	run.client.reply = req => ++attempt === 1 ? { output, usage: { inputTokens: 55_000, reasoningTokens: 99, outputTokens: 120 } }
		: { output: prune(ids(req).slice(0, 8)), usage: undefined };
	await run.optimize();
	const [record] = run.records();
	assert.equal(record?.status, 'completed', record?.error ?? '');
	assert.equal(record.requests[0]?.retryMode, 'full');
	assert.equal(retries.mock.callCount(), 1);
	const [first, second] = run.requests.filter(isCompaction) as [IModelRequest, IModelRequest];
	assert.ok(JSON.stringify(first.input).includes(replacement.toString('base64')));
	assert.equal(record.requests[0]!.predictedInputTokens, estimate(first));
	assert.deepEqual(second.tools, first.tools);
	assert.deepEqual(second.input.slice(0, first.input.length), first.input);
	const extra = second.input.slice(first.input.length);
	assert.equal(extra.length, 5);
	assert.deepEqual(extra.slice(0, 3), output);
	assert.equal((extra[3] as { type: string }).type, 'function_call_output');
	assert.equal((extra[3] as { call_id: string }).call_id, 'abc');
	assert.equal((extra[4] as { role: string }).role, 'developer');
	assert.equal(record.requests[1]!.predictedInputTokens, 55_000 + 99 + estimateTokens(extra.slice(1)));
});

test('纠错时首问图片已删除：重问仍按 full 回放，不能继续套用旧图片的输入实报', async t => {
	const run = setup(t, {});
	const { runtime, memberId } = run;
	const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
	const image = runtime.attachments.save('pic.png', png);
	runtime.timeline.appendUserInput(memberId, { text: '看图', attachmentIds: [image.attachmentId] });
	await runtime.runs.idle();
	await run.send(40);
	let attempt = 0;
	run.client.reply = req => {
		if (++attempt === 1) {
			rmSync(image.path);
			return { output: [say('bad')], usage: { inputTokens: 39_000, outputTokens: 20 } };
		}
		return { output: prune(ids(req).slice(0, 8)), usage: undefined };
	};
	await run.optimize();
	const record = run.records()[0]!;
	assert.equal(record.status, 'completed', record.error ?? '');
	assert.equal(record.requests[0]!.retryMode, 'full');
	const [first, second] = run.requests.filter(isCompaction) as [IModelRequest, IModelRequest];
	assert.match(JSON.stringify(first.input), /data:image/);
	assert.match(JSON.stringify(second.input), /Image unavailable/);
	assert.deepEqual(second.input.at(-2), say('bad'));
	assert.equal((second.input.at(-1) as { role: string }).role, 'developer');
	assert.equal(record.requests[1]!.predictedInputTokens, estimate(second));
});

test('图片在读取前变大，更新后的装载预算必须阻止超窗发送', async t => {
	const run = setup(t, {}, 60_000);
	const { runtime, memberId } = run;
	const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
	const image = runtime.attachments.save('pic.png', png);
	const materialize = runtime.resources.materialize.bind(runtime.resources);
	runtime.resources.materialize = (...args) => {
		const next = Buffer.concat([png, Buffer.from('changed')]);
		next.writeUInt32BE(9_600, 16);
		next.writeUInt32BE(9_600, 20);
		writeFileSync(image.path, next);
		runtime.resources.materialize = materialize;
		return materialize(...args);
	};
	runtime.timeline.appendUserInput(memberId, { text: '看图', attachmentIds: [image.attachmentId] });
	await runtime.runs.idle();
	assert.equal(run.requests.length, 0);
	assert.match(runtime.runs.stopReason(memberId)?.error ?? '', /超过对话模型上限 60000/);
});
