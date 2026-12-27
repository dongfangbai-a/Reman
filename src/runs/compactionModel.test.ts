import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Secrets } from '../common/secrets.ts';
import type { IMemberDefinition } from '../members/definition.ts';
import { PendingFileOperationError } from '../members/fileOperations.ts';
import { ModelError, type IModelRequest, type IModelResponse } from '../models/client.ts';
import { ModelConfig } from '../models/config.ts';
import { Runtime } from '../runtime.ts';
import { addAi, temporaryDirectory } from '../testing.ts';
import { readRunDiagnostics } from './requestDiagnostics.ts';
import { estimateTokens } from './tokens.ts';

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
		reply: (request: IModelRequest): IModelResponse => ({ output: request.textFormat ? prune(ids(request).slice(0, 10)) : [say('好')], usage: undefined }),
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

for (const trigger of ['manual', 'idle', 'before_request', 'after_run'] as const) {
	test(`专用压缩模型：${trigger} 按对话窗口触发、按较小窗口分段，普通回复保持原模型`, async t => {
		const auto = trigger === 'before_request' || trigger === 'after_run';
		const run = setup(t, {
			compactionModel: trigger === 'manual' ? custom : globalChoice,
			idleCompaction: { enabled: true, tokens: 80_000, idleMinutes: 55 },
		}, auto ? 100_000 : 200_000);
		if (trigger === 'after_run') run.client.reply = req => ({
			output: req.textFormat ? prune(ids(req).slice(0, 10)) : [say('A'.repeat(50_000))], usage: undefined,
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
		const calls = run.requests.filter(request => request.textFormat);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.connection.apiKey, 'cheap-key');
		assert.equal(calls[0]!.model, 'small');
		for (const call of calls) assert.deepEqual(call.textFormat, { type: 'json_object' });
		assert.equal(calls[0]!.maxOutputTokens, 1234);
		assert.equal(calls[0]!.reasoningEffort, effort);
		assert.equal(estimate(calls[0]!), record.partialTokens);
		assert.ok(estimate(calls[0]!) <= 51_200);
		assert.ok(run.requests.filter(req => !req.textFormat).every(req => req.model === 'large' && req.reasoningEffort === 'high'));
		if (trigger === 'before_request') assert.equal(run.requests.at(-1)!.model, 'large');
	});
}

test('专用压缩模型：同一轮降级和纠错沿用首份选择，下一轮读取新设置，用量按实际供应商记账', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 200_000, 140_000);
	await run.send(46);
	let attempt = 0;
	run.client.reply = req => {
		if (++attempt === 1) {
			run.config.compactionModel.enabled = false;
			throw new ModelError('http_400', 'unsupported json_object', { source: 'sdk.http', httpStatus: 400, parameter: 'text.format' });
		}
		return { output: attempt === 2 ? [say('坏方案')] : prune(ids(req).slice(0, 6)), usage: { inputTokens: estimate(req), cachedTokens: 0, outputTokens: 3 } };
	};
	await run.optimize();
	assert.deepEqual(run.requests.slice(1).map(r => [r.model, r.reasoningEffort, r.textFormat?.type]), [
		['small', 'low', 'json_object'], ['small', 'low', undefined], ['small', 'low', undefined],
	]);
	assert.equal(run.records()[0]?.compactionRatio, 1);
	assert.equal(run.runtime.runs.usage().groups.find(group => group.provider === 'other')?.requests, 2);
	await run.optimize();
	assert.deepEqual(run.records()[1]?.compactionModel, { ...conversation, source: 'conversation', reasoning: 'high' });
	assert.equal(run.requests.at(-1)!.textFormat?.type, 'json_object');
});

test('只有明确且可重发的格式拒绝才降级，省略格式后再被拒绝不循环请求', async t => {
	const run = setup(t, {});
	await run.send(46);
	const rejected = { source: 'sdk.http', httpStatus: 400, parameter: 'text.format' } as const;
	const failures = [
		new ModelError('http_400', 'json_object unsupported', { source: 'sdk.http', httpStatus: 400 }),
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
		assert.deepEqual(run.requests.at(-1)?.textFormat, { type: 'json_object' });
		assert.equal(run.records().at(-1)?.status, 'failed');
	}
	const before = run.requests.length;
	run.client.reply = () => { throw new ModelError('http_422', 'fixture', { ...rejected, httpStatus: 422, parameter: 'response_format.type' }); };
	await run.optimize();
	assert.deepEqual(run.requests.slice(before).map(r => r.textFormat), [{ type: 'json_object' }, undefined]);
	assert.equal(run.records().at(-1)?.status, 'failed');
	assert.equal(run.records().at(-1)?.requests[0]?.formatFallbackRequestIds?.length, 1);
});

for (const failure of ['引用丢失', '窗口过小', '上游出错'] as const) {
	test(`专用压缩模型：${failure} 不影响无需整理的对话，绝不让对话模型代为整理`, async t => {
		const run = setup(t, { compactionModel: globalChoice }, 100_000, failure === '窗口过小' ? 1000 : 100_000);
		if (failure === '引用丢失') run.config.providers.pop();
		run.client.reply = req => {
			if (req.textFormat) throw new ModelError('server', '服务停止', false);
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
		assert.equal(run.requests.filter(r => r.textFormat && r.model === 'large').length, 0);
		assert.ok(run.runtime.runs.hasPendingWake(run.memberId));
	});
}

test('跨模型整理后重开 SQLite，沿用对话校准和后续变化，不误触发七成整理，也不拿压缩用量校准新对话模型', async t => {
	const run = setup(t, { compactionModel: custom }, 200_000, 350_000);
	run.client.reply = req => ({
		output: req.textFormat ? prune(ids(req).slice(0, 5)) : [
			{ type: 'reasoning', summary: [{ type: 'summary_text', text: '想'.repeat(70_000) }] }, say('好'),
		],
		usage: {
			inputTokens: req.textFormat ? estimate(req) : estimateTokens([...req.tools, ...req.input].filter(item => !('type' in item) || item.type !== 'reasoning')),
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
	assert.ok(calibration.tokens < 140_000 && calibration.ratio! < 0.8);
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
			output: req.textFormat ? [say(JSON.stringify({ ops: [{ op: 'prune', ids: ids(req).slice(0, 20) }],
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
	run.client.reply = req => ({ output: req.textFormat ? prune(ids(req).slice(10, 20)) : [say('好')], usage: undefined });
	await run.optimize();
	const first = run.records()[0]!;
	assert.equal(first.status, 'completed');
	assert.equal(first.reuse?.units, 10);
	await run.restart();
	await run.optimize();
	const second = run.records()[1]!;
	assert.equal(second.status, 'completed');
	assert.deepEqual(second.reuse, first.reuse);
	assert.ok(run.requests.slice(response).every(request => request.textFormat));
	await run.send(22);
	run.client.reply = req => ({ output: req.textFormat ? prune(ids(req).slice(14, 24)) : [say('好')], usage: undefined });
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
	assert.ok(run.requests.slice(response).every(request => request.textFormat));
	assert.equal(run.requests.at(-1)?.model, conversation.model);
});

test('跨供应商同名模型：去掉外来加密思考，保留摘要，图片占位参与预算，后续对话仍带原来的图片和思考', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 200_000, 150_000);
	run.config.compactionModel.model = 'large';
	run.config.providers[1]!.models[0]!.model = 'large';
	run.client.reply = req => ({
		output: req.textFormat ? prune(ids(req).slice(0, 6)) : [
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
			output: req.textFormat ? prune(ids(req).slice(0, 14)) : [say('好')],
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
		const first = run.requests.find(req => req.textFormat)!;
		assert.equal(record?.status, 'completed', record?.error ?? '');
		assert.equal(record.trigger, 'before_request');
		// 对话锚点的分母按原图估算，分子按实际发送的占位文字计数，因此有图时倍率略低于 2。
		const ratio = record.conversationCalibration?.ratio;
		assert.ok(ratio && ratio > 1.8 && (withImage ? ratio < 2 : ratio === 2));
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
	assert.deepEqual(run.requests.filter(req => req.textFormat).map(req => req.model), ['small', 'small', 'small']);
});

test('旧倍率偏低，连续超窗逐次缩段，忽略中间的普通错误，成功后解除限制', async t => {
	const run = setup(t, { compactionModel: custom });
	await run.send(70);
	const success = (req: IModelRequest) => ({ output: prune(ids(req).slice(0, 4)), usage: { inputTokens: estimate(req), cachedTokens: 0, outputTokens: 1 } });
	run.client.reply = success;
	await run.optimize();
	assert.equal(run.records()[0]?.compactionRatio, 1);
	run.client.reply = () => { throw new ModelError('stream_error', 'json_object 请求输入过长', { source: 'event.error', code: 'context_length_exceeded' }); };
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
	assert.ok(run.requests.filter(r => r.textFormat).every(r => r.textFormat?.type === 'json_object' && r.model === 'small'));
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
			assert.equal(run.requests.filter(req => req.textFormat).length, i);
			assert.ok(run.requests.filter(req => req.textFormat).every(req => req.model === 'small'));
			return;
		}
		assert.equal(record.requests.length, 1);
	}
	assert.fail('不应反复发送无法缩小的分组');
});

test('压缩预算独立校准，重启后仍按目标模型的倍率和窗口分段，压缩的大用量不改变对话校准', async t => {
	const run = setup(t, { compactionModel: custom }, 200_000, 100_000);
	run.client.reply = req => ({
		output: req.textFormat ? prune(ids(req).slice(0, 3)) : [say('好')],
		usage: { inputTokens: estimate(req) * (req.textFormat ? 2 : 1), cachedTokens: 0, outputTokens: 2 },
	});
	await run.send(42);
	await run.optimize();
	assert.equal(run.records()[0]?.compactionRatio, 2);
	assert.equal(run.records()[0]?.conversationCalibration?.ratio, 1);
	await run.restart();
	await run.optimize();
	const second = run.records()[1]!;
	assert.ok(second.partialTokens && second.partialTokens * 2 <= 80_000);
	assert.equal(second.conversationCalibration?.ratio, 1);
	assert.equal(second.compactionRatio, 2);
});

test('对话窗口较小，宽窗口压缩模型仍按对话窗口判断低压缩并重问，回退只采用第一份用量', async t => {
	const run = setup(t, { compactionModel: globalChoice }, 100_000, 300_000);
	let count = 0;
	run.client.reply = req => req.textFormat ? {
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
		output: req.textFormat ? prune(ids(req).slice(0, 5)) : [{ type: 'reasoning', encrypted_content: 'same-model' }, say('好')],
		usage: { inputTokens: estimate(req) * (req.textFormat ? 2 : 1), cachedTokens: 0, outputTokens: 2 },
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
	assert.equal(run.records()[0]?.conversationCalibration?.ratio, 1);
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
	assert.ok(compact.textFormat);
	assert.equal(compact.reasoningEffort, 'medium');
});

test('默认思考强度不作用于专用压缩模型，跟随对话时成员自己的思考强度优先', async t => {
	const run = setup(t, { compactionModel: custom });
	run.config.defaultReasoning = 'medium';
	await run.send(40);
	await run.optimize();
	const dedicated = run.requests.at(-1)!;
	assert.ok(dedicated.textFormat);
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
	assert.ok(follow.textFormat);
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
	assert.ok(compact.textFormat);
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
		if (!req.textFormat) return { output: [say('继续回复')], usage: undefined };
		if (++asked === 1) {
			run.runtime.memberFolders.update(run.memberId, { definition: { model: { provider: 'other', name: 'small' }, reasoning: 'medium' } });
			return { output: [say('无效')], usage: undefined };
		}
		return { output: prune(ids(req).slice(0, 10)), usage: undefined };
	};
	await run.send(22);
	assert.deepEqual(run.requests.map(req => [req.model, req.reasoningEffort, !!req.textFormat]), [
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
	run.client.reply = req => req.textFormat ? {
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

test('不支持比较参数只去掉诊断重试一次，沿用 JSON 对象格式，后续请求不重复探测', async t => {
	const run = setup(t, {});
	run.client.reply = req => {
		if (!req.textFormat) return { output: [say('好')], usage: undefined, responseId: 'resp_a', supportsCacheComparison: true };
		if (req.comparisonResponseId) throw new ModelError('http_400', '拒绝诊断', { source: 'sdk.http', httpStatus: 400, parameter: 'prompt_cache_options' });
		return { output: prune(ids(req).slice(0, 4)), usage: { cacheWriteTokens: 0 } };
	};
	await run.send(54);
	await run.optimize();
	assert.equal(run.records()[0]?.status, 'completed');
	assert.equal(run.records()[0]?.requests[0]?.cacheDiagnostic?.type, 'unsupported');
	assert.equal(run.records()[0]?.requests[0]?.automaticRetries, 1);
	assert.deepEqual(run.requests.map(r => r.comparisonResponseId), [undefined, 'resp_a', undefined]);
	assert.deepEqual(run.requests[2]?.input, run.requests[1]?.input);
	assert.equal(run.requests[2]?.textFormat?.type, 'json_object');
	await run.optimize();
	assert.equal(run.requests.length, 4);
	assert.equal(run.requests.at(-1)?.comparisonResponseId, undefined);
	assert.equal(run.runtime.runs.usage().cacheWriteReports, 2);
});
