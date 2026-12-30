import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IModelList } from '../api/types.ts';
import { changeModel, matchingProviders, modelOptions, modelSettingsInput, modelUsers } from './modelPage.ts';

const ref = { provider: 'local', model: 'shared' };
const other = { provider: 'backup', model: 'shared' };
const entry = { model: 'shared', displayName: '快速模型', vision: true, allowMemberAllocation: true, contextWindow: 200000, maxOutputTokens: undefined };
const provider = { id: 'local', name: '主网关', apiKey: { preview: '…test', undecryptable: false }, baseUrl: 'https://invalid.test', endpointMode: 'auto' as const,
	models: [entry, { ...entry, model: 'slow', displayName: '慢速模型', allowMemberAllocation: false }] };
const list: IModelList = { defaultModel: ref, defaultSubMemberModel: ref, defaultReasoning: 'high', compactionModel: { ...other, enabled: true },
	providers: [provider, { ...provider, id: 'backup', name: '备用', models: [{ ...entry, allowMemberAllocation: false }] }], error: undefined };

test('选择框区分同名供应商下的同名模型，也区分同一供应商的重复别名', () => {
	const options = modelOptions([{ ...provider, models: [entry, { ...entry, model: 'other' }] }, { ...provider, id: 'backup', models: [entry] }]);
	assert.deepEqual(options.map(item => [item.value, item.label, item.description]), [
		['local\nshared', 'shared · local', '快速模型'], ['local\nother', 'other · local', '快速模型'], ['backup\nshared', '快速模型 · backup', 'shared'],
	]);
});

test('搜索命中供应商、ID、别名及其组合，不裁剪原始配置', () => {
	const match = (words: string[]) => matchingProviders(list.providers, words).map(item => [item.provider.id, item.models.length]);
	assert.deepEqual(match(['主网关']), [['local', 2]]);
	assert.deepEqual(match(['LOCAL', '快速']), [['local', 1]]);
	assert.deepEqual(match(['Shared']), [['local', 1], ['backup', 1]]);
	assert.deepEqual(match(['未知']), []);
	assert.deepEqual(match([]), [['local', 2], ['backup', 1]]);
});

test('成员跟随默认、专用整理及全局整理按实际供应商和模型计数，不重复、不计入已删成员和真人', () => {
	const member = { type: 'ai' as const, name: '甲', deleted: false, model: null };
	const members = [member, { ...member, name: '乙', model: ref, compactionModel: { mode: 'custom' as const, ...ref } },
		{ ...member, name: '丙', compactionModel: { mode: 'global' as const } }, { ...member, name: '丁', deleted: true },
		{ ...member, name: '戊', type: 'human' as const }, { ...member, name: '己', compactionModel: { mode: 'custom' as const, ...other } }];
	const users = modelUsers(list, members);
	assert.deepEqual(users.get('local\nshared'), ['甲', '乙', '丙', '己']);
	assert.deepEqual(users.get('backup\nshared'), ['丙', '己']);
	assert.deepEqual(modelUsers({ ...list, compactionModel: { ...other, enabled: false } }, members).get('backup\nshared'), ['己']);
});

test('开关只提交目标字段，不重发密钥、其他授权、默认思考和专用整理设置', () => {
	const input = modelSettingsInput(list);
	const changed = changeModel(input, list, ref, { field: 'vision', value: false });
	assert.equal(changed.providers[0]?.models[0]?.vision, false);
	assert.equal(changed.providers[1]?.models[0]?.vision, true);
	assert.equal(list.providers[0]?.models[0]?.vision, true);
	assert.doesNotMatch(JSON.stringify(changed), /apiKey|allowMemberAllocation|defaultSubMemberModel|defaultReasoning|compactionModel/);
	assert.deepEqual(changeModel(input, list, other, { field: 'defaultModel' }).defaultModel, other);
	assert.throws(() => changeModel(input, list, { ...ref, model: 'missing' }, { field: 'vision', value: true }), /已被删除/);
});

test('设为下属默认模型必须仍可选用，撤销其权限必须先确认', () => {
	const input = modelSettingsInput(list);
	assert.throws(() => changeModel(input, list, other, { field: 'defaultSubMemberModel' }), /未获/);
	assert.deepEqual(changeModel(input, list, ref, { field: 'defaultSubMemberModel' }).defaultSubMemberModel, ref);
	const revoke = { field: 'allowMemberAllocation' as const, value: false };
	assert.throws(() => changeModel(input, list, ref, revoke), /确认/);
	const changed = changeModel(input, list, ref, { ...revoke, confirmed: true });
	assert.equal(changed.providers[0]?.models[0]?.allowMemberAllocation, false);
	assert.equal(changed.providers[1]?.models[0]?.allowMemberAllocation, undefined);
	assert.deepEqual(changed.defaultModel, ref);
});
