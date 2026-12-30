import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_IDLE_COMPACTION } from '../../../src/members/idleCompaction.ts';
import type { IMember, IToolInfo } from '../api/types.ts';
import { EMPTY_FORM, directoryValue, fromMember, newFormFilled, newMemberForm, templateForm, toDefinition, type IAiForm } from './aiForm.ts';

/** 新建成员的默认工具和技能（工具和技能列表加载完之后表单里就是这些）。 */
const defaults = { tools: { shell: { enabled: true, policy: 'allow' as const } }, skills: ['weekly-report'] };
/** 打开弹窗、工具和技能加载完之后的样子。 */
const loaded = (form: IAiForm) => ({ ...form, ...defaults });
const filled = (form: IAiForm, directory: string | undefined, suggestedName = '一然') => newFormFilled(form, directory, defaults.tools, defaults.skills, suggestedName);

test('新建成员的表单：不给目录时用默认目录，给了目录时选「指定目录」并填好', () => {
	assert.deepEqual(newMemberForm(), EMPTY_FORM);
	assert.equal(newMemberForm().customDirectory, false);
	assert.equal(directoryValue(newMemberForm()), null);

	const form = newMemberForm('E:\\work\\reman');
	assert.equal(form.customDirectory, true);
	assert.equal(form.workingDirectory, 'E:\\work\\reman');
	assert.equal(directoryValue(form), 'E:\\work\\reman');
	// 其他字段和空白表单一样。
	assert.deepEqual({ ...form, customDirectory: false, workingDirectory: '' }, EMPTY_FORM);
});

test('新建时填过内容没有：预填的目录和推荐的名字不算，改了任何一项就算', () => {
	const directory = 'E:\\work\\reman';
	const form = loaded(newMemberForm(directory));

	// 只有预填的目录、默认的工具和技能、推荐的名字：不算填过。
	assert.equal(filled(form, directory), false);
	assert.equal(filled({ ...form, name: '' }, directory), false);
	assert.equal(filled({ ...form, name: '一然' }, directory), false);

	// 换回默认目录、改目录、改备注、改提示词、自己填了名字：都算填过。
	assert.equal(filled({ ...form, customDirectory: false }, directory), true);
	assert.equal(filled({ ...form, workingDirectory: 'E:\\work\\other' }, directory), true);
	assert.equal(filled({ ...form, description: '备注' }, directory), true);
	assert.equal(filled({ ...form, prompt: '提示词' }, directory), true);
	assert.equal(filled({ ...form, name: '白露' }, directory), true);

	// 基准跟着预填的目录走：拿不带预填的基准去比，会把没动过的预填表单当成填过内容。
	assert.equal(filled(form, undefined), true);
	// 没有预填目录时：空白表单不算填过，自己选了指定目录算填过。
	assert.equal(filled(loaded(newMemberForm()), undefined), false);
	assert.equal(filled({ ...loaded(newMemberForm()), customDirectory: true, workingDirectory: 'E:\\work\\reman' }, undefined), true);
});

test('预填的目录写进成员定义；换回默认目录时定义里没有工作目录', () => {
	const form = newMemberForm('E:\\work\\reman');
	assert.equal(toDefinition(form, id => id).workingDirectory, 'E:\\work\\reman');
	assert.equal(toDefinition({ ...form, customDirectory: false }, id => id).workingDirectory, undefined);
});

/** 模板成员：各配置都不是默认值。 */
const template: IMember = {
	memberId: 'M_A', name: '熊安', type: 'ai', description: '备注', directMessage: { mode: 'allow', memberIds: ['M_B'] }, groupInvite: { mode: 'deny', memberIds: ['M_C'] },
	prompt: '提示词', model: { provider: 'local', model: 'auto' }, reasoningEffort: 'high', tools: ['shell'], skills: ['weekly-report'], timeAwareness: false,
	maxTerminals: 5, idleCompaction: DEFAULT_IDLE_COMPACTION, avatar: null, workingDirectory: null, defaultWorkingDirectory: 'C:\\data\\workspaces\\M_A',
	workingDirectoryProblem: null, paused: false, createdAt: 0, deleted: false, deletedAt: null, purged: false, deletion: null,
};

test('以此成员为模板新建：配置照抄，名字留空；自己的默认工作目录不复制，自定义的复制', () => {
	// 没指定目录（用默认）：不复制，新成员用自己的默认目录。
	const plain = templateForm(template, undefined);
	assert.equal(plain.name, '');
	assert.equal(plain.description, '备注');
	assert.equal(plain.prompt, '提示词');
	assert.equal(plain.model, 'local\nauto');
	assert.equal(plain.reasoning, 'high');
	assert.deepEqual(plain.dmMemberIds, ['M_B']);
	assert.deepEqual(plain.groupMemberIds, ['M_C']);
	assert.equal(plain.timeAwareness, false);
	assert.equal(plain.maxTerminals, 5);
	assert.equal(plain.customDirectory, false);
	assert.equal(directoryValue(plain), null);

	// 指定的就是自己的默认目录（大小写、分隔符、末尾斜杠不同）：也不复制。
	const same = templateForm({ ...template, workingDirectory: 'c:/data/workspaces/m_a/' }, undefined);
	assert.equal(same.customDirectory, false);
	assert.equal(directoryValue(same), null);

	// 自定义目录：复制。
	const custom = templateForm({ ...template, workingDirectory: 'E:\\work\\reman' }, undefined);
	assert.equal(custom.customDirectory, true);
	assert.equal(directoryValue(custom), 'E:\\work\\reman');
});

test('以此成员为模板新建：工具的启用状态、审批方式和不存在的 MCP 组都带到表单', () => {
	const tools = [
		{ name: 'shell', configurable: true, enabled: true, policy: 'allow' },
		{ name: 'browser', configurable: true, enabled: false, policy: 'ask' },
		{ name: 'search_history', configurable: false, enabled: true, policy: 'allow', policies: [] },
		{ name: 'send_message', configurable: false, enabled: true, policy: 'allow', policies: [] },
	] as unknown as IToolInfo[];
	const form = templateForm({ ...template, tools: ['shell', 'mcp:demo'] }, tools);
	assert.deepEqual(form.tools, {
		shell: { enabled: true, policy: 'allow' },
		browser: { enabled: false, policy: 'ask' },
		'mcp:demo': { enabled: true, policy: 'ask' },
	});
	// 保存时只写启用的，审批方式另外记。
	assert.deepEqual(toDefinition(form, id => id).tools, ['mcp:demo', 'shell']);
});


test('压缩模型：新成员跟随对话，模板复制来源，切换对话模型不丢专用选择', () => {
	const save = (form: IAiForm) => toDefinition(form, id => id).compactionModel;
	assert.equal(save(newMemberForm()), undefined);
	const compactionModel = { mode: 'custom', provider: 'cheap', model: 'small', reasoning: 'low' } as const;
	const form = templateForm({ ...template, compactionModel }, undefined);
	assert.deepEqual(save({ ...form, model: '', reasoning: 'max' }), compactionModel);
	assert.deepEqual(save({ ...form, compactionReasoning: '' }), { mode: 'custom', provider: 'cheap', model: 'small' });
	assert.deepEqual(save({ ...form, compactionMode: 'global' }), { mode: 'global' });
	assert.deepEqual(save(templateForm({ ...template, compactionModel: { mode: 'global' } }, undefined)), { mode: 'global' });
	assert.equal(save({ ...form, compactionMode: 'conversation' }), undefined);
	assert.ok(filled({ ...loaded(EMPTY_FORM), compactionMode: 'custom' }, undefined));
});

test('编辑成员配置时保留已有快速模式，新建模板不默认开启', () => {
	const source = { ...template, fastMode: true as const };
	assert.equal(toDefinition(fromMember(source, undefined), id => id).fastMode, true);
	assert.equal(toDefinition(templateForm(source, undefined), id => id).fastMode, undefined);
});
