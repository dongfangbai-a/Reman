import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { addAi, temporaryDirectory, testRuntime } from '../testing.ts';
import { PendingFileOperationError } from './fileOperations.ts';

function pending(runtime: Runtime): number {
	return runtime.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM pending_file_operations')!.count;
}

test('外层回滚丢弃记忆、成员配置、条目和事件；提交时监听器能立即读取文件', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const member = addAi(runtime, '明月');
	const id = member.memberId;
	const folder = join(runtime.memberFolders.directory, member.name);
	const events: string[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'member.changed' || event.memberId !== id) return;
		events.push(runtime.memories.read(id));
	});
	const usageBefore = runtime.runs.contextUsage(id);
	const foldersBefore = runtime.memberFolders.snapshot();
	let failedItem = 0;
	let uncommittedUsage = 0;
	assert.throws(() => runtime.db.transaction(() => {
		runtime.memories.write(id, '未提交的记忆', false);
		runtime.memberFolders.update(id, { prompt: '未提交的设定' });
		failedItem = runtime.timeline.appendChangeNotice(id, { text: '临时说明'.repeat(200), brief: '临时说明' });
		uncommittedUsage = runtime.runs.contextUsage(id).usedTokens;
		assert.ok(uncommittedUsage > usageBefore.usedTokens);
		assert.deepEqual(runtime.memberFolders.snapshot(), foldersBefore);
		assert.equal(runtime.memories.read(id), '未提交的记忆');
		assert.equal(existsSync(join(folder, 'memory.md')), false);
		throw new Error('rollback');
	}), /rollback/);
	assert.equal(runtime.members.requireAi(id).prompt, '');
	assert.equal(runtime.memories.read(id), '');
	assert.equal(runtime.memories.stored(id), undefined);
	assert.deepEqual(events, []);
	assert.equal(pending(runtime), 0);
	assert.deepEqual(readdirSync(join(runtime.memberFolders.directory, '.pending-file-operations')), []);
	assert.deepEqual(runtime.runs.contextUsage(id), usageBefore);
	assert.deepEqual(runtime.memberFolders.snapshot(), foldersBefore);
	assert.equal(runtime.timeline.appendChangeNotice(id, { text: '正式说明', brief: '正式说明' }), failedItem);
	const committedUsage = runtime.runs.contextUsage(id);
	assert.ok(committedUsage.usedTokens > usageBefore.usedTokens);
	assert.ok(committedUsage.usedTokens < uncommittedUsage);
	assert.ok(committedUsage.categories.incoming > usageBefore.categories.incoming);
	runtime.memories.write(id, '已提交的记忆', false);
	assert.deepEqual(events, ['已提交的记忆']);
	assert.equal(readFileSync(join(folder, 'memory.md'), 'utf8'), '已提交的记忆\n');
	assert.equal(pending(runtime), 0);
});

test('同一事务中写回原文件内容也不能绕过等待落地的文件保留', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId, name } = addAi(runtime, '明月');
	const file = join(runtime.memberFolders.directory, name, 'memory.md');
	runtime.memories.write(memberId, '原值', true);
	runtime.db.transaction(() => {
		runtime.memories.write(memberId, '新值', false);
		assert.throws(() => runtime.memories.write(memberId, '原值', false), /文件正在提交/);
		assert.equal(runtime.memories.read(memberId), '新值');
	});
	assert.equal(runtime.memories.read(memberId), '新值');
	assert.equal(runtime.memories.stored(memberId)?.known, '新值');
	assert.equal(readFileSync(file, 'utf8'), '新值\n');
	assert.equal(pending(runtime), 0);
});

for (const phase of ['写入前', '清空前', '清空后'] as const) {
	test(`记忆在${phase}中断，重启恢复已提交操作且不重放`, async t => {
		const clear = phase !== '写入前';
		const directory = temporaryDirectory(t);
		const path = join(directory, 'journal.sqlite');
		const open = () => new Runtime(path, { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null });
		let runtime = open();
		const member = addAi(runtime, '明月');
		const file = join(runtime.memberFolders.directory, member.name, 'memory.md');
		runtime.memories.write(member.memberId, '原值', true);
		const internals = runtime.memberFiles as unknown as { finish(): void; replaceTarget(staging: string, target: unknown): void };
		if (phase === '清空后') {
			const replace = internals.replaceTarget.bind(internals);
			t.mock.method(internals, 'replaceTarget', (staging: string, target: unknown) => {
				replace(staging, target);
				throw new Error('interrupted');
			});
		} else t.mock.method(internals, 'finish', () => { throw new Error('interrupted'); });
		assert.throws(() => runtime.memories.write(member.memberId, clear ? '' : '新值', false), /interrupted/);
		assert.equal(pending(runtime), 1);
		if (phase === '清空后') assert.equal(existsSync(file), false);
		else assert.equal(readFileSync(file, 'utf8'), '原值\n');
		assert.equal(runtime.memberFiles.isBlocked(member.memberId), true);
		await runtime.close();
		for (let round = 0; round < 2; round++) {
			runtime = open();
			assert.equal(runtime.memories.read(member.memberId), clear ? '' : '新值');
			assert.equal(existsSync(file), !clear);
			assert.equal(pending(runtime), 0);
			assert.equal(runtime.memberFiles.isBlocked(member.memberId), false);
			assert.deepEqual(readdirSync(join(runtime.memberFolders.directory, '.pending-file-operations')), []);
			await runtime.close();
		}
	});
}

test('恢复遇到外部修改时保留用户数据，隔离当事成员并允许其他成员继续写入', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const member = addAi(runtime, '明月');
	const other = addAi(runtime, '浮云');
	const file = join(runtime.memberFolders.directory, member.name, 'memory.md');
	runtime.memories.write(member.memberId, '原值', true);
	const internals = runtime.memberFiles as unknown as { finish: () => void };
	const finish = t.mock.method(internals, 'finish', () => { throw new PendingFileOperationError('test', 'interrupted'); });
	assert.throws(() => runtime.memories.write(member.memberId, '目标值', false), PendingFileOperationError);
	finish.mock.restore();
	writeFileSync(file, '用户修改\n');
	runtime.memberFiles.recover();
	runtime.memberFolders.sync();
	assert.equal(readFileSync(file, 'utf8'), '用户修改\n');
	assert.equal(runtime.members.requireAi(member.memberId).deleted, false);
	assert.equal(runtime.memories.read(member.memberId), '目标值');
	assert.throws(() => runtime.memories.write(member.memberId, '再次写入', false), PendingFileOperationError);
	runtime.memories.write(other.memberId, '可以继续', false);
	assert.equal(runtime.memories.read(other.memberId), '可以继续');
	assert.equal(pending(runtime), 1);
	writeFileSync(file, '原值\n');
	runtime.memberFiles.recover();
	assert.equal(readFileSync(file, 'utf8'), '目标值\n');
	assert.equal(pending(runtime), 0);
});

for (const damage of ['missing stage', 'invalid payload', 'unreadable target'] as const) {
	test(`恢复遇到 ${damage} 保留待办和原文件，其他成员仍可写入`, async t => {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		const one = addAi(runtime, '明月');
		const two = addAi(runtime, '浮云');
		const root = runtime.memberFolders.directory;
		const path = join(root, one.name, 'memory.md');
		runtime.memories.write(one.memberId, '原值', true);
		const files = runtime.memberFiles as unknown as { finish: () => void; read: typeof runtime.memberFiles.read };
		const finish = t.mock.method(files, 'finish', () => { throw new Error('interrupted'); });
		assert.throws(() => runtime.memories.write(one.memberId, '目标值', false), /interrupted/);
		finish.mock.restore();
		const row = runtime.db.get<{ operation_id: string; payload: string }>('SELECT operation_id, payload FROM pending_file_operations')!;
		const stage = join(root, '.pending-file-operations', row.operation_id, one.memberId, 'memory.md');
		const read = files.read.bind(files);
		const readFailure = damage === 'unreadable target' ? t.mock.method(files, 'read', (name: string, file: Parameters<typeof read>[1]) => {
			if (name === one.name && file === 'memory.md') throw new Error('injected read failure');
			return read(name, file);
		}) : undefined;
		if (damage === 'missing stage') rmSync(stage);
		if (damage === 'invalid payload') runtime.db.run("UPDATE pending_file_operations SET payload = '{' WHERE operation_id = ?", row.operation_id);
		runtime.memberFiles.recover();
		runtime.memberFolders.sync();
		assert.equal(pending(runtime), 1);
		assert.ok(runtime.memberFiles.isBlocked(one.memberId));
		assert.equal(readFileSync(path, 'utf8'), '原值\n');
		runtime.memories.write(two.memberId, '独立操作', true);
		assert.equal(runtime.memories.read(two.memberId), '独立操作');
		readFailure?.mock.restore();
		if (damage === 'missing stage') writeFileSync(stage, '目标值\n');
		if (damage === 'invalid payload') runtime.db.run('UPDATE pending_file_operations SET payload = ? WHERE operation_id = ?', row.payload, row.operation_id);
		runtime.memberFiles.recover();
		assert.equal(readFileSync(path, 'utf8'), '目标值\n');
		assert.equal(pending(runtime), 0);
	});
}
