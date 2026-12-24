import { isRecord } from '../common/json.ts';
import type { IModelRef } from './config.ts';

export const REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 专用模型不指定思考强度时由供应商决定。全局关闭时仍可保留上次选择。 */
interface ISelection extends IModelRef {
	readonly reasoning?: string;
}

export interface IGlobalCompactionModel extends ISelection {
	readonly enabled: boolean;
}

/** 省略表示跟随对话，跟随全局时不复制具体模型。 */
export type MemberCompactionModel = { readonly mode: 'global' } | ({ readonly mode: 'custom' } & ISelection);

/** 两份配置共用同一套模型和强度校验。 */
export function selectionProblem(value: unknown, scope: 'global' | 'member'): string | undefined {
	if (!isRecord(value)) return 'compactionModel 必须是对象';
	if (scope === 'member' && value.mode === 'global') {
		return Object.keys(value).length === 1 ? undefined : '跟随全局时 compactionModel 只能包含 mode';
	}
	if (scope === 'global' && typeof value.enabled !== 'boolean') return 'compactionModel.enabled 必须是 true 或 false';
	if (scope === 'member' && value.mode !== 'custom') return 'compactionModel.mode 只能是 global 或 custom';
	const fields = [scope === 'global' ? 'enabled' : 'mode', 'provider', 'model', 'reasoning'];
	const unknown = Object.keys(value).filter(key => !fields.includes(key));
	if (unknown.length) return `compactionModel 中无法识别的字段：${unknown.join('、')}`;
	for (const key of ['provider', 'model']) {
		const text = value[key];
		if (typeof text !== 'string' || !text.trim()) return `compactionModel.${key} 必须是非空字符串`;
	}
	if (value.reasoning !== undefined && !(REASONING_LEVELS as readonly unknown[]).includes(value.reasoning)) {
		return `compactionModel.reasoning 只能是 ${REASONING_LEVELS.join('、')} 之一`;
	}
	return undefined;
}
