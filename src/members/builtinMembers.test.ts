import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { testRuntime } from '../testing.ts';
import { BUILTIN_MEMBER_NAMES } from './builtinMembers.ts';

test('第一次启动创建三个内置成员，保留默认设置并配置私聊', async t => {
	const runtime = testRuntime(t);
	runtime.seedBuiltinMembers();

	const byName = (name: string) => runtime.members.findByName(name)!;
	const butler = byName(BUILTIN_MEMBER_NAMES.butler);
	const documents = byName(BUILTIN_MEMBER_NAMES.documents);
	const maker = byName(BUILTIN_MEMBER_NAMES.maker);
	assert.deepEqual(runtime.members.list().map(member => member.name), ['知微', '文澜', '行者']);
	assert.deepEqual([butler.description, documents.description, maker.description], [
		'Reman 管家，配置成员、群聊和工具',
		'文档助手，处理文档、表格和 PDF',
		'创造助手，写技能、路由和工具',
	]);

	const defaultTools = runtime.tools.defaultEnabledNames();
	const defaultSkills = runtime.skills.defaults();
	for (const member of [butler, documents, maker]) {
		assert.ok(member.prompt);
		for (const tool of defaultTools) assert.ok(member.tools?.includes(tool), `${member.name} 缺少默认工具 ${tool}`);
		for (const skill of defaultSkills) assert.ok(member.skills.includes(skill), `${member.name} 缺少默认技能 ${skill}`);
	}
	assert.ok(butler.tools?.includes('manage_group'));
	assert.ok(butler.skills.includes('manage-members'));
	assert.ok(documents.tools?.includes('custom:pdf'));
	assert.ok(documents.skills.includes('office-documents'));
	assert.ok(maker.tools?.includes('terminal'));
	for (const skill of ['write-skill', 'write-event-routes', 'create-custom-tool']) assert.ok(maker.skills.includes(skill));

	assert.ok(runtime.tools.available(butler.memberId).some(tool => tool.name === 'manage_group'));
	assert.ok(runtime.tools.available(documents.memberId).some(tool => tool.name === 'read_pdf'));
	assert.ok(runtime.tools.available(documents.memberId).some(tool => tool.name === 'pdf_edit'));
	assert.ok(runtime.tools.available(maker.memberId).some(tool => tool.name === 'terminal'));

	assert.equal(runtime.members.canDirectMessage(butler, documents), true);
	assert.equal(runtime.members.canDirectMessage(butler, maker), true);
	assert.equal(runtime.members.canDirectMessage(documents, maker), false);
	assert.deepEqual(butler.directMessage, { mode: 'allow', memberIds: [documents.memberId, maker.memberId].sort() });
	assert.deepEqual(documents.directMessage, { mode: 'allow', memberIds: [butler.memberId] });
	assert.deepEqual(maker.directMessage, { mode: 'allow', memberIds: [butler.memberId] });

	// 已经创建过成员，再启动不会重复创建；创建真人也不影响。
	runtime.seedBuiltinMembers();
	assert.equal(runtime.members.list().length, 3);
	runtime.members.createHuman('明月');
	runtime.seedBuiltinMembers();
	assert.equal(runtime.members.list().length, 4);
	await runtime.close();
});

test('内置成员创建失败时清理这次已经建好的文件夹', async t => {
	const runtime = testRuntime(t);
	const directory = runtime.memberFolders.directory;
	// 预先放一个同名坏文件夹，让第三个成员创建失败。
	mkdirSync(join(directory, BUILTIN_MEMBER_NAMES.maker));
	writeFileSync(join(directory, BUILTIN_MEMBER_NAMES.maker, 'member.json'), 'not json');
	runtime.memberFolders.sync();
	assert.equal(runtime.members.list().length, 0);

	assert.throws(() => runtime.seedBuiltinMembers(), /已存在|成员文件有误/);
	assert.equal(runtime.members.list().length, 0);
	assert.equal(existsSync(join(directory, BUILTIN_MEMBER_NAMES.butler)), false);
	assert.equal(existsSync(join(directory, BUILTIN_MEMBER_NAMES.documents)), false);
	assert.equal(existsSync(join(directory, BUILTIN_MEMBER_NAMES.maker)), true);
	await runtime.close();
});
