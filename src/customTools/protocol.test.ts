import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addAi, temporaryDirectory, testModels, testRuntime } from '../testing.ts';
import { Workspaces } from '../members/workspaces.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import { readFolder } from './definition.ts';
import { linkStructuredImages } from '../tools/structuredImages.ts';
import type { IModelClient, IModelRequest, IModelResponse } from '../models/client.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';

function folder(t: Parameters<typeof temporaryDirectory>[0], value: object, script: string, name = 'sample'): string {
	const root = temporaryDirectory(t);
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(join(root, name, 'tool.json'), JSON.stringify(value));
	writeFileSync(join(root, name, 'main.mjs'), script);
	return root;
}

function tool(overrides: object = {}): object {
	return {
		label: '路径工具', defaultPolicy: 'auto',
		autoPolicy: { label: '工作目录外写入须审批', description: '普通读取直接执行，工作目录外写入须审批' },
		tools: [{
			name: 'path_tool', label: '处理路径', description: '处理路径',
			parameters: {
				type: 'object',
				properties: {
					input: { type: 'string' }, inputs: { type: 'array', items: { type: 'string' } }, output: { type: 'string' },
					options: { type: 'object', properties: { image: { type: 'string' } } },
					items: { type: 'array', items: { type: 'object', properties: { source: { type: 'string' } } } },
				},
			},
			accesses: [
				{ paths: ['/input', '/inputs', '/options/image', '/items/*/source'], mode: 'read' },
				{ paths: ['/output'], mode: 'write' },
			],
			processDirectory: 'temporary', script: 'main.mjs', returns: '{ text: string }',
			...overrides,
		}],
	};
}

test('自定义工具 auto：读取普通外部文件直接允许，工作目录外写入审批，敏感数据不管 allow 都审批', async t => {
	const script = `let input=''; for await (const chunk of process.stdin) input+=chunk; const data=JSON.parse(input); process.stdout.write(JSON.stringify({content:[{type:'text',text:JSON.stringify({output:data.arguments.output,temporary:data.temporaryDirectory})}]}));`;
	const builtin = folder(t, tool(), script);
	const data = temporaryDirectory(t);
	const runtime = testRuntime(t, { builtinCustomToolsDirectory: builtin, dataDirectory: data, ...runtimeDirectories(data) });
	const ai = addAi(runtime, '沈安', { tools: ['custom:sample'] });
	const workspace = new Workspaces(runtime.members).directory(ai.memberId);
	const outside = join(temporaryDirectory(t), 'outside.txt');
	const inside = join(workspace, 'inside.txt');
	const sensitive = join(data, 'access-token');
	const context = { memberId: ai.memberId, workingDirectory: workspace, signal: new AbortController().signal, call: { runId: 1, callId: 'c', itemId: 1 }, runAllowed: new Set<string>() };
	const info = runtime.tools.list(ai.memberId).find(item => item.name === 'custom:sample')!;
	assert.deepEqual(info.policies, ['ask', 'auto', 'allow']);
	assert.deepEqual(info.autoPolicy, { label: '工作目录外写入须审批', description: '普通读取直接执行，工作目录外写入须审批' });
	const pathTool = runtime.tools.get('path_tool')!;
	assert.deepEqual(await pathTool.needsApproval!(context, { input: outside, output: inside }), undefined);
	assert.deepEqual(await pathTool.needsApproval!(context, { input: outside, output: outside }), [`工作目录以外：${outside}`]);
	assert.deepEqual(await pathTool.protectedReasons!(context, { input: sensitive }), ['涉及运行时的令牌和密钥：access-token']);
	assert.deepEqual(await pathTool.protectedReasons!(context, { output: join(data, 'members', '沈安', 'member.json') }), ['修改成员配置：沈安']);

	// 目录按调用隔离，成员工作目录和工具实现目录都不被污染。
	const result = await runtime.tools.call(context, 'path_tool', JSON.stringify({ output: inside }));
	assert.equal(result.isError, false, result.output);
	const value = JSON.parse(result.output);
	assert.equal(value.output, inside);
	assert.ok(value.temporary.toLowerCase().startsWith(join(data, 'tool-temp', 'custom', 'sample').toLowerCase()), JSON.stringify({ temporary: value.temporary, expected: join(data, 'tool-temp', 'custom', 'sample') }));
	assert.equal(existsSync(value.temporary), false, '本次调用的临时目录应在结束后清理');
});

test('自定义工具目录字段：persistentDirectory 按需使用，临时 cwd 不等于成员工作目录', async t => {
	const root = temporaryDirectory(t);
	const output = join(root, 'persistent');
	const builtin = folder(t, tool({ processDirectory: 'tool', accesses: [] }), `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let input=''; for await (const chunk of process.stdin) input+=chunk;
const data=JSON.parse(input);
const value={ cwd: process.cwd(), toolDirectory: data.toolDirectory, workingDirectory: data.workingDirectory, temporaryDirectory: data.temporaryDirectory, persistentDirectory: data.persistentDirectory, persistentExists: existsSync(data.persistentDirectory) }; process.stdout.write(JSON.stringify({content:[{type:'text',text:JSON.stringify(value)}]}));
`);
	const runtime = testRuntime(t, { builtinCustomToolsDirectory: builtin, toolOutputsDirectory: output });
	const ai = addAi(runtime, '沈安', { tools: ['custom:sample'] });
	const workspace = new Workspaces(runtime.members).directory(ai.memberId);
	const context = { memberId: ai.memberId, workingDirectory: workspace, signal: new AbortController().signal };
	const result = await runtime.tools.call(context, 'path_tool', '{}');
	assert.equal(result.isError, false, result.output);
	const value = JSON.parse(result.output);
	assert.equal(value.cwd, value.toolDirectory);
	assert.equal(value.workingDirectory, workspace);
	assert.notEqual(value.cwd, workspace);
	assert.equal(value.temporaryDirectory, null);
	assert.equal(value.persistentDirectory, join(output, 'custom', 'sample'));
	assert.equal(value.persistentExists, false, JSON.stringify(value));
});

test('自定义工具协议：auto 缺少 accesses、路径引用错误和读写冲突在加载时拒绝', t => {
	const root = temporaryDirectory(t);
	for (const [name, definition, message] of [
		['missing-policy', { ...tool(), autoPolicy: undefined }, 'defaultPolicy 为 auto 时必须提供 autoPolicy'],
		['missing', tool({ accesses: undefined }), '使用 auto 时每个工具都必须声明 accesses'],
		['pointer', tool({ accesses: [{ paths: ['/unknown'], mode: 'read' }] }), '路径 /unknown 不在参数 Schema 中'],
		['conflict', tool({ accesses: [{ paths: ['/input'], mode: 'read' }, { paths: ['/input'], mode: 'write' }] }), '路径 /input 不能同时声明为 read 和 write'],
	] as const) {
		mkdirSync(join(root, name), { recursive: true });
		writeFileSync(join(root, name, 'tool.json'), JSON.stringify(definition));
		writeFileSync(join(root, name, 'main.mjs'), '');
		assert.throws(() => readFolder(join(root, name)), { message });
	}
});

test('自定义工具 structuredContent 图片按序号关联，重复、遗漏和越界都报错', async t => {
	const builtin = folder(t, tool({ accesses: [], processDirectory: 'tool' }), `
const image={type:'image',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',mimeType:'image/png'};
const pages=[{image:{imageIndex:1,source:'第一页'}}];
process.stdout.write(JSON.stringify({content:[{type:'image',data:image.data,mimeType:image.mimeType}],structuredContent:{pages}}));
`);
	const runtime = testRuntime(t, { builtinCustomToolsDirectory: builtin });
	const ai = addAi(runtime, '沈安', { tools: ['custom:sample'] });
	const context = { memberId: ai.memberId, workingDirectory: new Workspaces(runtime.members).directory(ai.memberId), signal: new AbortController().signal };
	const pathTool = runtime.tools.get('path_tool')!;
	const value = await runtime.tools.runWithValue(pathTool, context, {}).then(outcome => outcome.value) as { pages: { image: { image_url: string; source: string; path: string } }[] };
	assert.ok(value, `structuredContent 应返回 pages：${JSON.stringify(value)}`);
	assert.ok(value.pages, 'structuredContent 应返回 pages');
	assert.match(value.pages[0]!.image.image_url, /^resource:/);
	assert.equal(value.pages[0]!.image.source, '第一页');
	assert.ok(existsSync(value.pages[0]!.image.path));
	const result = await runtime.tools.call(context, 'path_tool', '{}');
	assert.equal(result.isError, false);
	assert.equal(result.images?.length, 1);
	assert.match(result.output, /Image 1 \| Path:/);
	assert.ok(!result.output.includes('base64'));
	assert.equal(readFileSync(value.pages[0]!.image.path).length > 0, true);
});

class ScriptModel implements IModelClient {
	readonly requests: IModelRequest[] = [];
	script: IModelOutputItem[][] = [];
	async respond(request: IModelRequest): Promise<IModelResponse> {
		this.requests.push(request);
		return { output: this.script[this.requests.length - 1] ?? [], usage: undefined };
	}
}
const modelCall = (callId: string, name: string, args: object): IModelOutputItem => ({ type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) });

test('执行前复核：审批期间新增敏感写入目标时拒绝，已批准的原目标可执行', async t => {
	for (const sensitive of [false, true]) {
		const data = temporaryDirectory(t);
		const definition = { ...tool(), defaultPolicy: 'ask' };
		const builtin = folder(t, definition, `let input=''; for await (const chunk of process.stdin) input+=chunk; process.stdout.write(JSON.stringify({content:[{type:'text',text:'ok'}]}));`);
		const model = new ScriptModel();
		const runtime = testRuntime(t, { dataDirectory: data, ...runtimeDirectories(data), builtinCustomToolsDirectory: builtin, models: testModels(), modelClient: model, portableGitDirectory: null });
		const human = runtime.members.createHuman('张三');
		const ai = addAi(runtime, '沈安', { tools: ['custom:sample'] });
		const outside = temporaryDirectory(t);
		const output = sensitive ? join(data, 'members', '沈安', 'approved.json') : join(outside, 'out.txt');
		let asked = false;
		runtime.events.subscribe(({ event }) => {
			if (event.type !== 'approval.changed' || asked) return;
			const pending = runtime.approvals.list({ memberId: ai.memberId, pendingOnly: true });
			if (pending.length === 0) return;
			asked = true;
			if (!sensitive) {
				renameSync(outside, `${outside}-before`);
				symlinkSync(join(data, 'members'), outside, 'junction');
			}
			runtime.approvals.approve(pending[0]!.approvalId);
		});
		try {
			model.script = [[modelCall('c1', 'path_tool', { output })], []];
			runtime.runs.start();
			runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '开始');
			await runtime.runs.idle();
			const results = runtime.timeline.all(ai.memberId).filter(item => item.kind === 'tool_result');
			assert.equal(results.length, 1);
			const result = results[0]!.result;
			assert.equal(result.isError, !sensitive, result.output);
			if (sensitive) assert.equal(result.output, 'ok');
			else assert.match(result.output, /执行前检查未通过|真实目标发生变化/u);
			assert.equal(asked, true);
		} finally { await runtime.close(); }
	}
});

test('执行前复核：脚本内调用和转后台任务都保留审批前的快照', async t => {
	for (const mode of ['script', 'background'] as const) {
		const data = temporaryDirectory(t);
		const definition = { ...tool(), defaultPolicy: 'ask' };
		const builtin = folder(t, definition, `let input=''; for await (const chunk of process.stdin) input+=chunk; process.stdout.write(JSON.stringify({content:[{type:'text',text:'ok'}]}));`);
		const model = new ScriptModel();
		const runtime = testRuntime(t, { dataDirectory: data, ...runtimeDirectories(data), builtinCustomToolsDirectory: builtin, models: testModels(), modelClient: model, portableGitDirectory: null, backgroundAfterMs: 1, earlyBackgroundAfterMs: 1 });
		const human = runtime.members.createHuman('张三');
		const ai = addAi(runtime, '沈安', { tools: ['custom:sample', 'run_tool_script'] });
		const outside = temporaryDirectory(t);
		const output = join(outside, 'out.txt');
		let asked = false;
		runtime.events.subscribe(({ event }) => {
			if (event.type !== 'approval.changed' || asked) return;
			const pending = runtime.approvals.list({ memberId: ai.memberId, pendingOnly: true });
			if (pending.length === 0) return;
			asked = true;
			renameSync(outside, `${outside}-before`);
			symlinkSync(join(data, 'members'), outside, 'junction');
			runtime.approvals.approve(pending[0]!.approvalId);
		});
		try {
			const invocation = mode === 'script'
				? modelCall('c1', 'run_tool_script', { script: `return await tools.path_tool(${JSON.stringify({ output })});` })
				: modelCall('c1', 'path_tool', { output });
			model.script = [[invocation], []];
			runtime.runs.start();
			runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '开始');
			await runtime.runs.idle();
			await runtime.tasks.idle();
			await runtime.runs.idle();
			const results = runtime.timeline.all(ai.memberId).flatMap(item => item.kind === 'tool_result' ? [{ output: item.result.output, isError: item.result.isError }] : item.kind === 'task_result' ? [{ output: item.task.output ?? '', isError: item.task.status === 'failed' }] : []);
			// 外层脚本或后台说明本身可能成功；关键是内层目标复核必须失败，且没有写到替换后的敏感目录。
			assert.ok(results.some(result => result.isError && /执行前检查未通过|真实目标发生变化/u.test(result.output)), `${mode}: ${JSON.stringify(results)}`);
			assert.equal(asked, true, mode);
			assert.equal(existsSync(join(data, 'members', 'out.txt')), false, mode);
			assert.ok(runtime.tasks.list(ai.memberId).every(task => task.status !== 'running'), mode);
		} finally { await runtime.close(); }
	}
});

test('结构化图片描述不完整、重复或越界时拒绝执行', () => {
	const image = { type: 'input_image' as const, image_url: 'resource:ABCDEFGH.png', detail: 'auto' as const, source: '默认', path: 'x.png' };
	assert.throws(() => linkStructuredImages({ pages: [{ image: { imageIndex: 2, source: '越界' } }] }, [image]), /无效/);
	assert.throws(() => linkStructuredImages({ pages: [{ image: { imageIndex: 1, source: 'a' } }, { image: { imageIndex: 1, source: 'b' } }] }, [image]), /重复/);
	assert.throws(() => linkStructuredImages({ pages: [{ image: { imageIndex: 1, source: 'a' } }] }, []), /无效/);
});
