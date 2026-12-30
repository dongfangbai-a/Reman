import { runtimeRules } from '../runs/rules.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { IModelClient, IModelRequest, IModelResponse } from '../models/client.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import type { ContextSnapshots } from '../runs/snapshots.ts';
import { Runtime } from '../runtime.ts';
import { addAi, memoryOf, temporaryDirectory, testModels, testRuntime } from '../testing.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';
import { applyMemoryOperation, checkMemoryLimit, MEMORY_LIMIT } from './memory.ts';

/** 假的模型：第 n 次请求返回 script[n]，并记下每次请求。 */
class FakeModel implements IModelClient {
	readonly requests: IModelRequest[] = [];
	script: IModelOutputItem[][] = [];

	async respond(request: IModelRequest): Promise<IModelResponse> {
		this.requests.push(request);
		await Promise.resolve();
		return { output: this.script[this.requests.length - 1] ?? [], usage: undefined };
	}
}

function call(callId: string, name: string, args: object): IModelOutputItem {
	return { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) };
}

function memorySection(request: IModelRequest): string | undefined {
	return memoryOf(request.input);
}

function snapshotsOf(runtime: Runtime): ContextSnapshots {
	return (runtime.runs as unknown as { snapshots: ContextSnapshots }).snapshots;
}

for (const restart of [false, true]) {
	test(`成员目录缺失保留记忆，软删除恢复后继续请求（启动时 ${restart}）`, async t => {
		let runtime: Runtime;
		t.after(() => runtime.close());
		const directory = temporaryDirectory(t);
		const model = new FakeModel();
		const options = { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testModels(), modelClient: model };
		const open = () => new Runtime(join(directory, 'runtime.sqlite'), options);
		runtime = open();
		const { memberId, name } = addAi(runtime, '沈安');
		const folder = join(options.membersDirectory, name);
		const file = join(folder, 'memory.md');
		runtime.memories.write(memberId, '开头记忆', true);
		snapshotsOf(runtime).prepare(runtime.members.requireAi(memberId));
		runtime.memories.write(memberId, '成员更新', false);
		const saved = runtime.memories.stored(memberId);
		if (restart) await runtime.close();
		rmSync(folder, { recursive: true });
		if (restart) runtime = open();
		else {
			runtime.memories.checkExternalChanges();
			assert.equal(runtime.memories.read(memberId), '成员更新');
			runtime.memberFolders.sync();
		}
		assert.equal(runtime.members.get(memberId)?.deleted, true);
		assert.equal(runtime.members.backup(memberId).memory, '成员更新');
		assert.deepEqual(runtime.memories.stored(memberId), saved);
		runtime.restoreMember(memberId);
		assert.equal(readFileSync(file, 'utf8'), '成员更新\n');
		assert.deepEqual(runtime.memories.stored(memberId), saved);
		runtime.runs.start();
		const send = async () => {
			runtime.timeline.appendUserInput(memberId, { text: '继续' });
			await runtime.runs.idle();
			return memorySection(model.requests.at(-1)!);
		};
		assert.equal(await send(), '开头记忆');
		rmSync(file);
		runtime.memberFolders.sync();
		assert.equal(runtime.members.get(memberId)?.deleted, false);
		assert.equal(runtime.members.backup(memberId).memory, '');
		assert.equal(await send(), undefined);
	});
}

for (const synced of [false, true]) {
	test(`外部记忆回到开头后自改保留 B，旧全文不恢复（先对账 ${synced}）`, async t => {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		const ai = addAi(runtime, '沈安');
		const id = ai.memberId;
		const file = join(runtime.memberFolders.directory, ai.name, 'memory.md');
		const snapshots = snapshotsOf(runtime);
		const compact = () => snapshots.prepare(ai, { reusableTokens: 30_000 });
		const memoryNotices = () => runtime.timeline.all(id).flatMap(item => item.kind === 'change_notice' ? [{ id: item.itemId, text: item.notice.text }] : []);
		runtime.memories.write(id, 'M0 开头', true);
		const opening = snapshots.prepare(ai).prefix[1];
		runtime.memories.write(id, '原全文', false);
		compact();
		const oldNotice = memoryNotices()[0]!;
		assert.match(oldNotice.text, /原全文/);
		writeFileSync(file, 'M1 用户改动\n');
		runtime.memories.checkExternalChanges();
		writeFileSync(file, 'M0 开头\n');
		if (synced) {
			runtime.memories.checkExternalChanges();
			assert.equal(runtime.memories.stored(id)?.pending, null);
			assert.equal(runtime.memories.stored(id)?.notified, null);
			assert.deepEqual(snapshots.prepare(ai).prefix[1], opening);
			assert.equal(memoryNotices().length, 1);
			assert.equal(snapshots.current(ai).memoryReplay.get(oldNotice.id), null);
		}
		runtime.memories.write(id, 'M2 成员改动', false);
		assert.equal(runtime.memories.stored(id)?.pending, 'member');
		assert.equal(runtime.memories.stored(id)?.notified, null);
		assert.deepEqual(snapshots.prepare(ai).prefix[1], opening);
		assert.equal(memoryNotices().length, 1);
		assert.equal(snapshots.current(ai).memoryReplay.get(oldNotice.id), null);
		runtime.timeline.setContextState(id, [oldNotice.id], 'pruned', null);
		compact();
		assert.equal(memoryNotices().filter(notice => notice.text.includes('原全文')).length, 1);
		assert.match(memoryNotices().at(-1)!.text, /M2 成员改动/);
		writeFileSync(file, '尚未采用的用户改动\n');
		runtime.memories.write(id, '成员接着编辑', false);
		assert.equal(runtime.memories.stored(id)?.pending, 'user');
		assert.equal(memoryOf(snapshots.prepare(ai).prefix), '成员接着编辑');
	});
}

test('监听前正式准备同步记忆备份，预览与外层回滚不落地', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const ai = addAi(runtime, '沈安');
	const id = ai.memberId;
	const file = join(runtime.memberFolders.directory, ai.name, 'memory.md');
	const snapshots = snapshotsOf(runtime);
	runtime.memories.write(id, 'M2 旧备份', true);
	snapshots.prepare(ai);
	writeFileSync(file, 'M3 外部文件\n');
	const checkOld = () => {
		assert.equal(runtime.members.backup(id).memory, 'M2 旧备份');
		assert.equal(runtime.memories.stored(id)?.known, 'M2 旧备份');
	};
	const preview = await runtime.runs.contextPreview(id);
	const previewInput = preview.items.map(item => item.value).filter(value => value !== null && typeof value === 'object');
	assert.equal(memoryOf(previewInput), 'M3 外部文件');
	checkOld();
	assert.throws(() => runtime.db.transaction(() => {
		assert.equal(memoryOf(snapshots.prepare(ai).prefix), 'M3 外部文件');
		assert.equal(runtime.members.backup(id).memory, 'M3 外部文件');
		throw new Error('rollback');
	}), /rollback/);
	checkOld();
	assert.equal(memoryOf(snapshots.prepare(ai).prefix), 'M3 外部文件');
	assert.equal(runtime.members.backup(id).memory, 'M3 外部文件');
	assert.equal(runtime.memories.stored(id)?.known, 'M3 外部文件');
	runtime.memberFolders.remove(id);
	assert.equal(existsSync(file), false);
	runtime.restoreMember(id);
	assert.equal(readFileSync(file, 'utf8'), 'M3 外部文件\n');
	assert.equal(memoryOf(snapshots.prepare(runtime.members.requireAi(id)).prefix), 'M3 外部文件');
});

for (const known of ['M3 已提交', '']) {
	test(`记忆读取失败保留已提交的 known 和来源（空值 ${known === ''}）`, async t => {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		const ai = addAi(runtime, '沈安');
		const id = ai.memberId;
		const snapshots = snapshotsOf(runtime);
		runtime.memories.write(id, 'M0 开头', true);
		const opening = snapshots.prepare(ai).prefix[1];
		runtime.memories.write(id, known, false);
		const saved = runtime.memories.stored(id);
		// 复现旧代码在监听前采用新文件后留下不同步的恢复备份。
		runtime.members.saveMemory(id, 'M2 旧备份');
		const file = join(runtime.memberFolders.directory, ai.name, 'memory.md');
		rmSync(file, { force: true });
		mkdirSync(file);
		const warn = t.mock.method(console, 'warn', () => {});
		assert.equal(runtime.memories.read(id), known);
		assert.equal(warn.mock.callCount(), 1);
		assert.match(String(warn.mock.calls[0]!.arguments[0]), /读取成员.*记忆失败/);
		runtime.memories.checkExternalChanges();
		assert.deepEqual(snapshots.prepare(ai).prefix[1], opening);
		assert.deepEqual(runtime.memories.stored(id), saved);
		assert.equal(runtime.members.backup(id).memory, 'M2 旧备份');
	});
}

test('记忆说明写清由成员自己维护，只长期保留稳定内容', t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const description = runtime.tools.get('manage_memory')!.description;
	assert.match(description, /"# Your memory" section at the start/);
	assert.match(description, /never compacted into a summary/);
	assert.match(description, /at most 3000 characters/);
	assert.doesNotMatch(description, /You maintain memory yourself|remains valid long term|still need later/);
	const rules = runtimeRules(false);
	assert.match(rules, /# Memory\n/);
	assert.match(rules, /Your memory is your own long-term record, maintained by you/);
	assert.match(rules, /only what remains valid long term/);
	assert.match(rules, /do not ask the user or other members to tidy it/);
});

test('记忆的修改：添加接在末尾；替换要求原文只出现一次，找不到时附上全文；删掉整行不留空行', () => {
	assert.equal(applyMemoryOperation('', { op: 'add', text: ' 张三喜欢周五开会 ' }), '张三喜欢周五开会');
	assert.equal(applyMemoryOperation('甲', { op: 'add', text: '乙' }), '甲\n乙');
	assert.equal(applyMemoryOperation('甲\n乙\n丙', { op: 'replace', oldText: '乙', newText: '丁' }), '甲\n丁\n丙');
	assert.equal(applyMemoryOperation('甲\n乙\n丙', { op: 'replace', oldText: '乙', newText: '' }), '甲\n丙');
	assert.throws(() => applyMemoryOperation('甲\n乙', { op: 'replace', oldText: '丙', newText: '丁' }), /old_text was not found.*\n甲\n乙$/s);
	assert.throws(() => applyMemoryOperation('甲乙甲', { op: 'replace', oldText: '甲', newText: '丁' }), /appears more than once/);
	assert.throws(() => applyMemoryOperation('', { op: 'replace', oldText: '甲', newText: '丁' }), /memory is currently empty/);
});

test('上限只拦变长的修改：超过上限后缩短的修改仍然可以做', () => {
	const full = 'x'.repeat(MEMORY_LIMIT);
	assert.doesNotThrow(() => checkMemoryLimit('', full));
	assert.throws(() => checkMemoryLimit(full, `${full}y`), /The memory update failed\. The memory would reach 3001 characters, over the 3000-character limit \(currently 3000\); tidy it up yourself and try again\. Here is the latest full memory:\nx{3000}$/);
	assert.doesNotThrow(() => checkMemoryLimit(`${full}yy`, `${full}y`));
});

test('记忆本来就已经超了（压缩后允许暂时超）：报错说当前字数，并附上全文', () => {
	const over = 'x'.repeat(MEMORY_LIMIT + 120);
	assert.throws(() => checkMemoryLimit(over, `${over}y`), /The memory update failed. The memory is currently 3120 characters, over the 3000-character limit; tidy it up yourself and try again. Here is the latest full memory:\nx{3120}$/);
});

test('记忆为空时一次就写超上限：只说原因，不说「这是最新记忆全文」，没东西可给', () => {
	assert.throws(() => checkMemoryLimit('', 'x'.repeat(MEMORY_LIMIT + 1)), /tidy it up yourself and try again.$/);
});

test('原文匹配到多处：报错里也附上全文，方便照着重做', () => {
	assert.throws(() => applyMemoryOperation('甲乙甲', { op: 'replace', oldText: '甲', newText: '丁' }), /The memory update failed. old_text appears more than once in the memory; check it against the latest full memory, include more of the original text and try again. Here is the latest full memory:\n甲乙甲$/);
});

test('manage_memory：写进 memory.md，结果写明字数；开头的记忆是快照，成员自己改的不刷新，用户改的刷新', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const ai = addAi(runtime, '沈安');
	const tool = (callId: string, args: object) => call(callId, 'manage_memory', args);
	model.script = [
		[tool('c1', { action: 'add', text: '张三喜欢周五开会' })],
		[tool('c2', { action: 'replace', old_text: '周四', new_text: '周五' })],
		[tool('c3', { action: 'add', text: 'x'.repeat(MEMORY_LIMIT) })],
		[],
		[],
	];
	runtime.runs.start();
	runtime.timeline.appendUserInput(ai.memberId, { text: '记一下' });
	await runtime.runs.idle();

	const results = runtime.timeline.all(ai.memberId).flatMap(item => item.kind === 'tool_result' ? [item.result.output] : []);
	assert.equal(results[0], 'Added. Memory contains 8 of 3000 characters.');
	assert.match(results[1]!, /old_text was not found.*\n张三喜欢周五开会$/s);
	assert.match(results[2]!, /^The memory update failed\. The memory would reach 3009 characters, over the 3000-character limit \(currently 8\); tidy it up yourself and try again\. Here is the latest full memory:\n张三喜欢周五开会$/s);
	const file = join(runtime.memberFolders.snapshot().folders.find(folder => folder.memberId === ai.memberId)!.path, 'memory.md');
	assert.equal(readFileSync(file, 'utf8'), '张三喜欢周五开会\n');
	// 这次运行开始时记忆是空的，后面几次请求开头也没有记忆。
	assert.deepEqual(model.requests.map(memorySection), [undefined, undefined, undefined, undefined]);

	runtime.memories.write(ai.memberId, '张三喜欢周一开会', true);
	runtime.timeline.appendUserInput(ai.memberId, { text: '改好了' });
	await runtime.runs.idle();
	assert.equal(memorySection(model.requests.at(-1)!), '张三喜欢周一开会');

	// 直接改文件：成员文件夹同步后刷新。
	writeFileSync(file, '\uFEFF张三喜欢周二开会\r\n');
	runtime.memberFolders.sync();
	runtime.timeline.appendUserInput(ai.memberId, { text: '又改了' });
	await runtime.runs.idle();
	assert.equal(memorySection(model.requests.at(-1)!), '张三喜欢周二开会');
	await runtime.close();
});
