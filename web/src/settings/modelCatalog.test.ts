import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyChanges, catalogRows, collectChanges, initialFields, limitError, type ModelDraft } from './modelCatalog.ts';

const local = { model: 'old', displayName: '自定义名', contextWindow: undefined, maxOutputTokens: 4096, vision: false, allowMemberAllocation: true };
const upstream = { model: 'new', contextWindow: 1_000_000, maxOutputTokens: 393216, vision: true, added: false, inputModalities: ['text', 'image'] };
const rows = catalogRows([local], [upstream, { ...upstream, model: 'old' }], ['manual']);

test('上游、手动和已添加按准确 ID 合并，缺席的已添加模型仍可编辑', () => {
	const list = catalogRows([local], [upstream, upstream], ['new', 'New']);
	assert.deepEqual(list.map(row => row.model), ['new', 'New', 'old']);
	assert.equal(list[0]?.upstream, upstream);
	assert.equal(list[2]?.local, local);
	assert.equal(initialFields(list[1]!).vision, false);
});

test('视觉和窗口仅预填新模型；最大输出和授权不从上游导入，选中旧模型不触发修改', () => {
	const selected = new Map(rows.map(row => [row.model, {}]));
	const { changes, errors } = collectChanges(rows, selected);
	assert.equal(errors.size + changes.edit.size, 0);
	assert.deepEqual(changes.add, [
		{ model: 'manual', displayName: 'manual', vision: false, contextWindow: undefined, maxOutputTokens: undefined, allowMemberAllocation: false },
		{ model: 'new', displayName: 'new', vision: true, contextWindow: 1_000_000, maxOutputTokens: undefined, allowMemberAllocation: false },
	]);
	assert.deepEqual(initialFields(rows[2]!), { displayName: '自定义名', contextWindow: '', maxOutputTokens: '4096', vision: false, allowMemberAllocation: true });
});

test('批量草稿只改变勾选项；取消或还原修改不回传旧授权，保留其他客户端的修改', () => {
	const selected = new Map<string, ModelDraft>([['old', { vision: true, allowMemberAllocation: true }], ['new', { vision: false }], ['manual', { displayName: ' 小模型 ', allowMemberAllocation: true }]]);
	selected.delete('new');
	const { changes } = collectChanges(rows, selected);
	assert.deepEqual(changes.edit.get('old'), { vision: true });
	const latest = { model: 'old', displayName: '新别名', contextWindow: 64000, maxOutputTokens: 8000, vision: false };
	const saved = applyChanges([latest], changes);
	assert.deepEqual(saved, [{ ...latest, vision: true }, { model: 'manual', displayName: '小模型', contextWindow: undefined, maxOutputTokens: undefined, vision: false, allowMemberAllocation: true }]);
	assert.throws(() => applyChanges([], changes), /变更/);
	assert.throws(() => applyChanges(saved, changes), /变更/);
});

test('清空可选值和明确关闭授权能够保存，数值错误按行标注', () => {
	const { changes, errors } = collectChanges(rows, new Map<string, ModelDraft>([
		['old', { displayName: '', allowMemberAllocation: false, maxOutputTokens: '' }], ['new', { contextWindow: '-1' }],
	]));
	assert.deepEqual(changes.edit.get('old'), { displayName: 'old', allowMemberAllocation: false, maxOutputTokens: undefined });
	assert.match(errors.get('new')!, /上下文长度/);
	for (const bad of ['1e6', '0', '-1', '1.5', '9007199254740992']) assert.ok(limitError('maxOutputTokens', bad));
	for (const valid of ['', '  ', ' 1024 ']) assert.equal(limitError('contextWindow', valid), undefined);
});
