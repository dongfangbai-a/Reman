import type { IModelEntry, IUpstreamModel } from '../api/types.ts';

export type ModelInput = Omit<IModelEntry, 'allowMemberAllocation'> & { readonly allowMemberAllocation?: boolean };
export interface CatalogRow {
	model: string;
	local?: IModelEntry;
	upstream?: IUpstreamModel;
}

/** 同一 ID 只出现一次。是否已添加以当前配置为准，不依赖拉取列表时的旧标记。 */
export function catalogRows(local: readonly IModelEntry[], upstream: readonly IUpstreamModel[], manual: readonly string[]): CatalogRow[] {
	const rows = new Map<string, CatalogRow>();
	for (const model of manual) rows.set(model, { model });
	for (const item of upstream) rows.set(item.model, { model: item.model, upstream: item });
	for (const item of local) rows.set(item.model, { ...rows.get(item.model), model: item.model, local: item });
	return [...rows.values()];
}

/** 只在新建时预填上游上下文与视觉。声明的最大输出不是请求参数。 */
export function initialFields({ model, local, upstream }: CatalogRow) {
	return {
		displayName: local && local.displayName !== model ? local.displayName : '',
		contextWindow: (local ? local.contextWindow : upstream?.contextWindow)?.toString() ?? '',
		maxOutputTokens: local?.maxOutputTokens?.toString() ?? '',
		vision: local?.vision ?? upstream?.vision ?? false,
		allowMemberAllocation: local?.allowMemberAllocation ?? false,
	};
}

export type ModelFields = ReturnType<typeof initialFields>;
export type ModelDraft = Partial<ModelFields>;
export type LimitKey = 'contextWindow' | 'maxOutputTokens';
export const limitLabels = { contextWindow: '上下文长度', maxOutputTokens: '输出上限' };
export function limitError(key: LimitKey, value: string) {
	const raw = value.trim();
	return raw && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) ? `${limitLabels[key]}须为正整数，或留空` : undefined;
}

export interface ModelChanges {
	add: IModelEntry[];
	edit: Map<string, Partial<ModelInput>>;
}

/** 勾选已有模型只为批量操作；只写入最终有变化的字段，尤其不回传未改动的授权。 */
export function collectChanges(rows: readonly CatalogRow[], selected: ReadonlyMap<string, ModelDraft>) {
	const changes: ModelChanges = { add: [], edit: new Map() };
	const errors = new Map<string, string>();
	for (const row of rows) {
		const draft = selected.get(row.model);
		if (!draft) continue;
		const { model, local } = row;
		const fields = { ...initialFields(row), ...draft };
		const error = limitError('contextWindow', fields.contextWindow) ?? limitError('maxOutputTokens', fields.maxOutputTokens);
		if (error) errors.set(model, error);
		const entry: IModelEntry = {
			model, displayName: fields.displayName.trim() || model, contextWindow: Number(fields.contextWindow) || undefined,
			maxOutputTokens: Number(fields.maxOutputTokens) || undefined, vision: fields.vision, allowMemberAllocation: fields.allowMemberAllocation,
		};
		if (!local) changes.add.push(entry);
		else {
			const keys = Object.keys(draft) as (keyof ModelDraft)[];
			const changed = keys.filter(key => local[key] !== entry[key]);
			if (changed.length) changes.edit.set(model, Object.fromEntries(changed.map(key => [key, entry[key]])));
		}
	}
	return { changes, errors };
}

/** 在保存时的最新列表上打补丁。不能把被删的旧行当成新增，也不能覆盖别人刚添加的模型。 */
export function applyChanges(current: readonly ModelInput[], { add, edit }: ModelChanges): ModelInput[] {
	const ids = new Set(current.map(item => item.model));
	if (add.some(item => ids.has(item.model)) || [...edit.keys()].some(id => !ids.has(id))) {
		throw new Error('模型列表已在别处变更，请重新打开面板后再试。');
	}
	return [...current.map(item => edit.has(item.model) ? { ...item, ...edit.get(item.model) } : item), ...add];
}

/** 上下文长度：200000 → 200k；按 1024 算的整数（131072、1048576）显示成 128k、1M。 */
export function contextSize(count: number): string {
	if (count < 1000) return String(count);
	if (count % 1_000_000 === 0) return `${count / 1_000_000}M`;
	if (count % 1_048_576 === 0) return `${count / 1_048_576}M`;
	if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(1))}M`;
	if (count % 1000 === 0) return `${count / 1000}k`;
	if (count % 1024 === 0) return `${count / 1024}k`;
	return `${Number((count / 1000).toFixed(1))}k`;
}
