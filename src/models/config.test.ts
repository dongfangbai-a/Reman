import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { Secrets } from '../common/secrets.ts';
import { addAi, temporaryDirectory, testRuntime } from '../testing.ts';
import type { IModelClient, IModelRequest, IModelResponse } from './client.ts';
import { ModelConfig } from './config.ts';
import { fetchUpstreamModels } from './upstream.ts';

class FakeModel implements IModelClient {
	readonly requests: IModelRequest[] = [];

	async respond(request: IModelRequest): Promise<IModelResponse> {
		this.requests.push(request);
		return { output: [], usage: undefined };
	}
}

test('多个供应商：成员按供应商用对应的地址和 key；修改配置不给 key 时沿用原来的，列表里不返回 key', async t => {
	let stored: unknown = {
		defaultModel: { provider: 'first', model: 'a' },
		providers: [
			{ id: 'first', baseUrl: 'http://first.test', apiKey: 'key-first-0000000', models: [{ model: 'a' }] },
			{ id: 'second', name: '第二家', baseUrl: 'http://second.test', apiKey: 'key-second', models: [{ model: 'b', contextWindow: 200_000 }] },
		],
	};
	const config = new ModelConfig(() => stored, value => stored = value);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: config, modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const guest = addAi(runtime, '陈屿', { model: { provider: 'second', name: 'b' } });
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '你好');
	await runtime.runs.idle();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: guest.memberId }, '你好');
	await runtime.runs.idle();
	assert.deepEqual(model.requests.map(request => [request.connection.baseUrl, request.connection.apiKey, request.model]), [
		['http://first.test', 'key-first-0000000', 'a'],
		['http://second.test', 'key-second', 'b'],
	]);

	assert.throws(() => config.update({ defaultModel: { provider: 'second', model: 'b' }, providers: [] }), /默认模型不存在/);
	const list = config.update({
		defaultModel: { provider: 'first', model: 'a' },
		providers: [{ id: 'first', baseUrl: 'http://first.test', models: [{ model: 'a', vision: true }] }],
	});
	assert.deepEqual(list.providers.map(provider => [provider.id, provider.apiKey]), [['first', { preview: '…0000', undecryptable: false }]]);
	assert.equal(config.resolve(null).provider.apiKey, 'key-first-0000000');
	assert.throws(() => config.update({ providers: [{ id: 'new', baseUrl: 'http://new.test', models: [] }] }), /apiKey 不能为空/);
	await runtime.close();
});

test('默认思考强度：成员没指定时用 defaultReasoning，成员自己的优先，预览参数里也是实际要发的强度', async t => {
	let stored: unknown = {
		defaultModel: { provider: 'only', model: 'a' },
		defaultReasoning: 'medium',
		providers: [{ id: 'only', baseUrl: 'http://only.test', apiKey: 'key-only-0000000', models: [{ model: 'a' }] }],
	};
	const config = new ModelConfig(() => stored, value => stored = value);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: config, modelClient: model });
	const human = runtime.members.createHuman('张三');
	const follower = addAi(runtime, '沈安');
	const own = addAi(runtime, '陈屿', { reasoning: 'low' });
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: follower.memberId }, '你好');
	await runtime.runs.idle();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: own.memberId }, '你好');
	await runtime.runs.idle();
	assert.deepEqual(model.requests.map(request => request.reasoningEffort), ['medium', 'low']);
	assert.deepEqual((await runtime.runs.contextPreview(follower.memberId)).params['reasoning'], { effort: 'medium', summary: 'concise' });
	assert.deepEqual((await runtime.runs.contextPreview(own.memberId)).params['reasoning'], { effort: 'low', summary: 'concise' });

	const providers = [{ id: 'only', baseUrl: 'http://only.test', models: [{ model: 'a' }] }];
	const base = { defaultModel: { provider: 'only', model: 'a' }, providers };
	assert.equal(config.resolve(null).defaultReasoning, 'medium');
	// 旧客户端更新时不带这个字段，沿用原设置；提交 null 清除。
	assert.equal(config.update(base).defaultReasoning, 'medium');
	assert.equal(config.resolve(null).defaultReasoning, 'medium');
	assert.equal(config.update({ ...base, defaultReasoning: null }).defaultReasoning, undefined);
	assert.equal(config.defaultReasoning(), undefined);
	assert.equal(config.resolve(null).defaultReasoning, undefined);
	assert.equal(config.update({ ...base, defaultReasoning: 'high' }).defaultReasoning, 'high');
	assert.equal(config.defaultReasoning(), 'high');
	assert.equal(config.resolve(null).defaultReasoning, 'high');
	for (const invalid of ['minimal', 'none', 'off', '', 1, true]) {
		assert.throws(() => config.update({ ...base, defaultReasoning: invalid }), /defaultReasoning 只能是/);
	}
	await runtime.close();
});

test('key 加密保存：读到明文的 key 加密写回，用的时候解密；换了钥匙时解不开，列表标出来，用到时报错，修改时原样留着；文件开头有 BOM 也能读', t => {
	const directory = temporaryDirectory(t);
	const path = join(directory, 'models.json');
	const secrets = Secrets.temporary();
	const providers = [
		{ id: 'first', baseUrl: 'http://first.test', apiKey: 'key-first-0000000', models: [{ model: 'a' }] },
		{ id: 'second', baseUrl: 'http://second.test', apiKey: 'key-second', models: [{ model: 'b' }] },
	];
	writeFileSync(path, `\uFEFF${JSON.stringify({ defaultModel: { provider: 'first', model: 'a' }, providers })}`);
	const config = ModelConfig.fromFile(path, secrets);
	assert.equal(config.resolve(null).provider.apiKey, 'key-first-0000000');
	const stored = () => (JSON.parse(readFileSync(path, 'utf8')) as { providers: { apiKey: string }[] }).providers.map(provider => provider.apiKey);
	const [first, second] = stored();
	assert.ok(first!.startsWith('enc:v1:') && second!.startsWith('enc:v1:'));
	assert.equal(secrets.decrypt(first!), 'key-first-0000000');
	assert.equal(config.list().providers[0]!.apiKey.preview, '…0000');

	// 网页端换了 key：加密后保存；没给 key 的沿用原来的密文。
	config.update({ defaultModel: { provider: 'first', model: 'a' }, providers: [{ ...providers[0], apiKey: 'key-new-11111111' }, { ...providers[1], apiKey: undefined }] });
	assert.equal(secrets.decrypt(stored()[0]!), 'key-new-11111111');
	assert.equal(stored()[1], second);

	// 换了钥匙：解不开的当作没填。
	const other = ModelConfig.fromFile(path, Secrets.temporary());
	assert.deepEqual(other.list().providers.map(provider => provider.apiKey), [
		{ preview: '', undecryptable: true },
		{ preview: '', undecryptable: true },
	]);
	assert.throws(() => other.resolve(null), /供应商 first 的 key 已加密保存，但无法用当前数据目录的密钥解密，须重新填写/);
	assert.throws(() => other.provider('second'), /须重新填写/);
	other.update({ defaultModel: { provider: 'first', model: 'a' }, providers: [{ ...providers[0], apiKey: 'key-again-2222222' }, { ...providers[1], apiKey: undefined }] });
	assert.equal(other.resolve(null).provider.apiKey, 'key-again-2222222');
	assert.equal(stored()[1], second);
	assert.equal(secrets.decrypt(stored()[1]!), 'key-second');
});

test('没有 models.json 时没有供应商，第一次保存时写出文件', t => {
	const config = ModelConfig.fromFile(join(temporaryDirectory(t), 'models.json'), Secrets.temporary());
	assert.deepEqual(config.list(), { defaultModel: undefined, defaultReasoning: undefined, providers: [], error: undefined });
	config.update({ providers: [{ id: 'first', baseUrl: 'http://first.test', apiKey: 'key-first-0000000', models: [] }] });
	assert.deepEqual(config.list().providers.map(provider => provider.id), ['first']);
});

test('拉取上游模型列表：带上 key，认出上下文长度和看图能力，标出已经添加的', async t => {
	let authorization: string | undefined;
	const server = createServer((request, response) => {
		authorization = request.headers.authorization;
		response.writeHead(200, { 'Content-Type': 'application/json' });
		response.end(JSON.stringify({
			object: 'list',
			data: [
				{ id: 'plain', object: 'model', owned_by: 'x' },
				{ id: 'rich', context_length: 131072, architecture: { input_modalities: ['text', 'image'] } },
				{ id: 'gateway', context_window: 1_000_000, max_output_tokens: 393216,
					modalities: { input: ['text', 'image', 'video', 'pdf'], output: ['text'] },
					supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, 'max', 'max', null, { private: 'other' }] },
				{ id: 'text', modalities: { input: ['text'], output: ['image'] } },
				{ id: 'legacy', modalities: { input: [] }, input_modalities: ['text', 'IMAGE'] },
				{ id: 'unknown', modalities: { input: [false, {}] }, max_output_tokens: -2, supported_reasoning_levels: [3] },
				{ id: 'rich' }, { id: '  ' }, null,
			],
		}));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const models = await fetchUpstreamModels({ id: 'local', name: 'local', baseUrl, endpointMode: 'auto', apiKey: 'secret', models: [{ model: 'plain', displayName: 'plain', contextWindow: undefined, maxOutputTokens: undefined, vision: false, allowMemberAllocation: false }] });
	assert.equal(authorization, 'Bearer secret');
	assert.deepEqual(models, [
		{ model: 'gateway', contextWindow: 1_000_000, maxOutputTokens: 393216, inputModalities: ['text', 'image', 'video', 'pdf'],
			reasoningLevels: ['low', 'high', 'max'], vision: true, added: false },
		{ model: 'legacy', contextWindow: undefined, vision: true, inputModalities: ['text', 'image'], added: false },
		{ model: 'plain', contextWindow: undefined, vision: undefined, added: true },
		{ model: 'rich', contextWindow: 131072, vision: true, inputModalities: ['text', 'image'], added: false },
		{ model: 'text', contextWindow: undefined, vision: false, inputModalities: ['text'], added: false },
		{ model: 'unknown', contextWindow: undefined, vision: undefined, added: false },
	]);
});
test('模型可以写输出上限：请求里带上 max_output_tokens；写错了是配置错误', async t => {
	let stored: unknown = {
		defaultModel: { provider: 'only', model: 'a' },
		providers: [{
			id: 'only', baseUrl: 'http://only.test', apiKey: 'key-only-000000',
			models: [{ model: 'a', contextWindow: 285_000, maxOutputTokens: 32_768 }],
		}],
	};
	const config = new ModelConfig(() => stored, value => stored = value);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: config, modelClient: model });
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '你好');
	await runtime.runs.idle();
	assert.equal(model.requests[0]?.maxOutputTokens, 32_768);

	assert.throws(
		() => config.update({ providers: [{ id: 'only', baseUrl: 'http://only.test', models: [{ model: 'a', maxOutputTokens: 0 }] }] }),
		/maxOutputTokens 必须是正整数/,
	);
});

test('供应商的 endpointMode 不写按 auto 算，只能是 auto 或 exact；地址里不能带查询和锚点', t => {
	let stored: unknown = { providers: [] };
	const config = new ModelConfig(() => stored, value => stored = value);
	const save = (provider: Record<string, unknown>) => config.update({ providers: [{ id: 'x', baseUrl: 'http://x.test', apiKey: 'key-x-000000', models: [], ...provider }] });
	assert.equal(save({}).providers[0]?.endpointMode, 'auto');
	assert.equal(save({ endpointMode: 'exact' }).providers[0]?.endpointMode, 'exact');
	assert.throws(() => save({ endpointMode: 'full' }), /endpointMode 只能是 auto 或 exact/);
	assert.throws(() => save({ baseUrl: 'http://x.test/v1?key=1' }), /不能带查询或锚点/);
	assert.throws(() => save({ baseUrl: 'http://x.test/v1#top' }), /不能带查询或锚点/);
});

test('压缩模型：缺省跟随对话、开关只影响跟随全局的成员、显式选择不继承思考强度', () => {
	const providers = [{ id: 'only', baseUrl: 'https://example.test', apiKey: 'key', models: [{ model: 'a' }, { model: 'b' }] }];
	const base = { defaultModel: { provider: 'only', model: 'a' }, providers };
	let stored: unknown = base;
	const config = new ModelConfig(() => stored, value => stored = value);
	const dialogue = config.resolve(null);
	const global = { mode: 'global' } as const;
	const custom = { mode: 'custom', provider: 'only', model: 'a' } as const;
	const selection = { provider: 'only', model: 'b', reasoning: 'low' };
	assert.equal(config.resolveCompaction(global, dialogue, 'high').model, dialogue);
	for (const enabled of [true, false]) {
		const compactionModel = { ...selection, enabled };
		config.update({ ...base, compactionModel });
		assert.deepEqual(config.update(base).compactionModel, compactionModel);
		const resolve = (choice?: typeof custom | typeof global) => {
			const result = config.resolveCompaction(choice, dialogue, 'high');
			return [result.model.entry.model, result.reasoningEffort, result.source];
		};
		assert.deepEqual(resolve(), ['a', 'high', 'conversation']);
		assert.deepEqual(resolve(global), enabled ? ['b', 'low', 'global'] : ['a', 'high', 'conversation']);
		assert.deepEqual(resolve(custom), ['a', null, 'custom']);
		const remove = () => config.update({ ...base, providers: [{ ...providers[0], models: [{ model: 'a' }] }] });
		if (enabled) assert.throws(remove, /全局压缩模型不存在/);
		else assert.equal(remove().compactionModel, undefined);
	}
	for (const invalid of [null, {}, selection, { enabled: true }, { ...selection, enabled: true, reasoning: 'off' }, { ...selection, enabled: false, extra: 1 }]) {
		assert.throws(() => config.update({ ...base, compactionModel: invalid }), /compactionModel/);
	}
});

test('压缩供应商的密钥失效时，仅在使用该模型时拒绝，配置列表不暴露密钥', () => {
	const secrets = Secrets.temporary();
	const file = {
		defaultModel: { provider: 'first', model: 'a' },
		compactionModel: { enabled: true, provider: 'second', model: 'b' },
		providers: [
			{ id: 'first', baseUrl: 'https://first.test', apiKey: secrets.encrypt('test-chat'), models: [{ model: 'a' }] },
			{ id: 'second', baseUrl: 'https://second.test', apiKey: Secrets.temporary().encrypt('test-cheap'), models: [{ model: 'b' }] },
		],
	};
	const config = new ModelConfig(() => file, undefined, secrets);
	const chat = config.resolve(null);
	assert.equal(chat.entry.model, 'a');
	assert.equal(config.resolveCompaction(undefined, chat, 'high').model, chat);
	assert.throws(() => config.resolveCompaction({ mode: 'global' }, chat, 'low'), /压缩模型.*不可用.*重新填写/);
	assert.throws(() => config.resolveCompaction({ mode: 'custom', provider: 'second', model: 'b' }, chat, null), /成员设置 → 压缩模型/);
	assert.doesNotMatch(JSON.stringify(config.list()), /test-cheap|test-chat|enc:v1/);
});

test('下属模型授权按供应商和模型名独立保存，旧客户端或无关更新不丢授权', () => {
	const primary = { provider: 'primary', model: 'shared' };
	const secondary = { provider: 'secondary', model: 'shared' };
	const common = { baseUrl: 'https://example.test', models: [{ model: 'shared' }] };
	const providers = [{ id: primary.provider, ...common }, { id: secondary.provider, ...common }];
	const base = { defaultModel: secondary, defaultReasoning: 'medium', providers };
	const secrets = Secrets.temporary();
	const key = secrets.encrypt('test-key-0000000');
	let stored: unknown = { ...base, providers: providers.map(provider => ({ ...provider, apiKey: key })) };
	const config = new ModelConfig(() => stored, value => stored = value, secrets);
	const authorized = { ...providers[0], models: [{ model: primary.model, allowMemberAllocation: true }] };
	const grant = () => config.update({ ...base, providers: [authorized, providers[1]], defaultSubMemberModel: primary });
	assert.deepEqual(config.subMemberModels(), { models: [], default_model: null });
	assert.ok(config.list().providers.every(provider => !provider.models[0]?.allowMemberAllocation));
	for (const bad of [secondary, { provider: 'other', model: 'shared' }, {}, { ...primary, extra: true }]) {
		const original = stored;
		assert.throws(() => config.update({ ...base, defaultSubMemberModel: bad }), /下属成员的默认模型|defaultSubMemberModel/);
		assert.equal(stored, original);
	}
	assert.throws(() => config.update({ ...base, providers: [{ ...authorized, models: [{ model: primary.model, allowMemberAllocation: 'true' }] }, providers[1]] }), /allowMemberAllocation 必须是/);
	assert.deepEqual(grant().defaultSubMemberModel, primary);
	assert.deepEqual(config.update(base).defaultSubMemberModel, primary);
	assert.deepEqual(config.list().providers.map(provider => provider.models[0]?.allowMemberAllocation), [true, false]);
	assert.deepEqual(config.update({ ...base, providers: [{ ...authorized, models: [...authorized.models, { model: 'new' }] }, providers[1]] })
		.providers[0]?.models.map(entry => entry.allowMemberAllocation), [true, false]);
	assert.equal(config.resolve(null).provider.id, secondary.provider);
	assert.equal(config.resolve(primary).provider.apiKey, 'test-key-0000000');
	assert.equal((stored as { providers: { apiKey: string }[] }).providers[0]?.apiKey, key);
	assert.equal(config.update({ ...base, defaultSubMemberModel: null }).defaultSubMemberModel, undefined);
	assert.equal(Object.hasOwn(stored as object, 'defaultSubMemberModel'), false);
	assert.equal(config.list().providers[0]?.models[0]?.allowMemberAllocation, true);
	for (const change of [
		[{ ...authorized, models: [{ model: primary.model, allowMemberAllocation: false }] }, providers[1]],
		[{ ...authorized, models: [] }, providers[1]],
		[providers[1]],
	]) {
		grant();
		assert.equal(config.update({ ...base, providers: change, defaultSubMemberModel: primary }).defaultSubMemberModel, undefined);
		assert.equal(config.subMemberModels().default_model, null);
		assert.equal(Object.hasOwn(stored as object, 'defaultSubMemberModel'), false);
		assert.equal(config.resolve(null).defaultReasoning, 'medium');
	}
});

test('下属目录忽略手工配置的失效引用和不可用密钥；普通默认模型不受影响', () => {
	const primary = { provider: 'primary', model: 'manual' };
	const secondary = { provider: 'secondary', model: 'shared' };
	const secrets = Secrets.temporary();
	const providers = [
		{ id: primary.provider, baseUrl: 'https://primary.test', apiKey: secrets.encrypt('test-key'), models: [{ model: primary.model }] },
		{ id: secondary.provider, baseUrl: 'https://secondary.test', apiKey: Secrets.temporary().encrypt('unavailable-key'), models: [{ model: secondary.model, allowMemberAllocation: true }] },
	];
	for (const defaultSubMemberModel of [primary, secondary, { model: 'missing' }]) {
		const config = new ModelConfig(() => ({ defaultModel: primary, defaultSubMemberModel, providers }), undefined, secrets);
		assert.deepEqual(config.subMemberModels(), { models: [], default_model: null });
		assert.equal(config.resolve(null).entry.model, primary.model);
	}
	let stored: unknown = { defaultModel: primary, defaultSubMemberModel: primary, providers };
	const config = new ModelConfig(() => stored, value => stored = value, secrets);
	const granted = { ...providers[0]!, models: [{ model: primary.model, allowMemberAllocation: true }] };
	assert.equal(config.update({ defaultModel: primary, providers: [granted, providers[1]] }).defaultSubMemberModel, undefined);
	assert.equal(Object.hasOwn(stored as object, 'defaultSubMemberModel'), false);
});
