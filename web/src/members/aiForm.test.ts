import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMPTY_FORM, directoryValue, newFormFilled, newMemberForm, toDefinition, type IAiForm } from './aiForm.ts';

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
