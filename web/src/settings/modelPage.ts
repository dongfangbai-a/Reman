import type { IMember, IModelEntry, IModelList, IModelRef } from '../api/types.ts';
import { modelKey } from '../members/aiForm.ts';
import type { ModelInput } from './modelCatalog.ts';

export type ProviderView = IModelList['providers'][number];
type ProviderInput = Omit<ProviderView, 'apiKey' | 'models'> & { readonly apiKey?: string; readonly models: readonly ModelInput[] };
export interface ModelsInput {
	readonly compactionModel?: IModelList['compactionModel'];
	readonly defaultModel: IModelRef | undefined;
	readonly defaultSubMemberModel?: IModelRef | null;
	readonly defaultReasoning?: string | null;
	readonly providers: readonly ProviderInput[];
}

/** 同一行可同时匹配供应商、原始 ID 和别名。只过滤显示内容，不将结果用作保存数据。 */
export function matchingProviders(providers: IModelList['providers'], words: string[]) {
	const terms = words.map(word => word.toLowerCase());
	return providers.flatMap(provider => {
		const text = `${provider.name} ${provider.id}`.toLowerCase();
		const remaining = terms.filter(term => !text.includes(term));
		if (!remaining.length) return [{ provider, models: provider.models }];
		const models = provider.models.filter(item => {
			const name = `${item.model} ${item.displayName}`.toLowerCase();
			return remaining.every(term => name.includes(term));
		});
		return models.length ? [{ provider, models }] : [];
	});
}

/** 三个模型选择框共用同一标识。别名重复时直接显示原名，选中后仍能区分。 */
export function modelOptions(providers: IModelList['providers']) {
	return providers.flatMap(provider => {
		const names = new Map<string, number>();
		for (const entry of provider.models) names.set(entry.displayName, (names.get(entry.displayName) ?? 0) + 1);
		return provider.models.map(entry => {
			const ref = { provider: provider.id, model: entry.model };
			const duplicate = names.get(entry.displayName)! > 1;
			const label = `${duplicate ? entry.model : entry.displayName} · ${provider.id}`;
			const description = entry.displayName !== entry.model ? (duplicate ? entry.displayName : entry.model) : undefined;
			return { provider, entry, ref, value: modelKey(provider.id, entry.model), label, description };
		});
	});
}

export function matchesModel(ref: IModelRef | undefined, target: IModelRef) {
	return ref?.provider === target.provider && ref.model === target.model;
}

export function availableForSubordinate(provider: ProviderView, model: IModelEntry) {
	return model.allowMemberAllocation && model.model.trim() === model.model && !provider.apiKey.undecryptable;
}

/** 对话模型（含跟随默认）、专用整理模型都计入；同一个成员使用两次也只记一次。 */
export function modelUsers(list: IModelList, members: readonly Pick<IMember, 'type' | 'name' | 'deleted' | 'model' | 'compactionModel'>[]) {
	const users = new Map<string, string[]>();
	const record = (ref: IModelRef, name: string) => {
		const key = modelKey(ref.provider, ref.model);
		const names = users.get(key);
		if (names) names.push(name);
		else users.set(key, [name]);
	};
	for (const member of members) {
		if (member.type !== 'ai' || member.deleted) continue;
		const chat = member.model ?? list.defaultModel;
		const choice = member.compactionModel;
		const compact = choice?.mode === 'custom' ? choice : choice?.mode === 'global' && list.compactionModel?.enabled ? list.compactionModel : undefined;
		if (chat) record(chat, member.name);
		if (compact && !matchesModel(chat, compact)) record(compact, member.name);
	}
	return users;
}

/** 密钥、未修改的授权和下属默认值均留给服务端沿用，不把页面看到的旧值再写回去。 */
export function modelSettingsInput(current: IModelList): ModelsInput {
	return {
		defaultModel: current.defaultModel,
		providers: current.providers.map(({ apiKey: _, models, ...provider }) => ({
			...provider, models: models.map(({ allowMemberAllocation: _allocation, ...entry }) => entry),
		})),
	};
}

export type ModelChange = { field: 'defaultModel' } | { field: 'defaultSubMemberModel' }
	| { field: 'vision'; value: boolean }
	| { field: 'allowMemberAllocation'; value: boolean; confirmed?: boolean };

/** 快捷操作只写目标字段。在队列中等待时，授权与下属默认项也可能已被其他操作改变。 */
export function changeModel(input: ModelsInput, current: IModelList, ref: IModelRef, change: ModelChange): ModelsInput {
	const provider = current.providers.find(item => item.id === ref.provider);
	const entry = provider?.models.find(item => item.model === ref.model);
	if (!provider || !entry) throw new Error('模型已被删除，请刷新页面。');
	if (change.field === 'defaultSubMemberModel') {
		if (!availableForSubordinate(provider, entry)) throw new Error('该模型不可用或未获下属选用授权。');
		return { ...input, defaultSubMemberModel: ref };
	}
	if (change.field === 'defaultModel') {
		if (provider.apiKey.undecryptable) throw new Error('请先重新填写供应商的密钥。');
		return { ...input, defaultModel: ref };
	}
	if (change.field === 'allowMemberAllocation' && !change.value && !change.confirmed && matchesModel(current.defaultSubMemberModel, ref)) {
		throw new Error('此模型刚被设为下属默认模型，请重新确认后再关闭。');
	}
	const { field, value } = change;
	return updateProvider(input, ref.provider, item => ({ ...item,
		models: item.models.map(model => model.model === ref.model ? { ...model, [field]: value } : model),
	}));
}

export function updateProvider(input: ModelsInput, providerId: string, change: (provider: ProviderInput) => ProviderInput): ModelsInput {
	if (!input.providers.some(provider => provider.id === providerId)) throw new Error('该供应商已被删除，请刷新页面。');
	return { ...input, providers: input.providers.map(provider => provider.id === providerId ? change(provider) : provider) };
}
