import { requestBody, type IFunctionTool, type IModelRequest } from '../models/client.ts';
import type { ContextInputKind } from './context.ts';
import { estimateItemTokens } from './tokens.ts';

/** 上下文预览的一项：展示用的原值（图片已换成占位），来源类型，和估算 token。展示用的说明由网页端生成。 */
export interface IContextPreviewItem {
	readonly value: unknown;
	readonly kind: ContextInputKind;
	readonly tokens: number;
}

/** 拼预览时每一项的原值和来源类型；input 和 kind 一一对应。 */
export interface IContextPreviewInput {
	readonly value: object;
	readonly kind: ContextInputKind;
	/** 估算 token 用的原值：换占位之前的那一份，和上下文用量同一个口径。 */
	readonly estimateValue: object;
}

/**
 * “现在如果请求一次，会发给上游什么”。它由正常请求前的同一份上下文拼出来，
 * 但不创建请求、不调用模型、不写时间线；图片由调用方换成占位（见 Resources.describe），不会把 base64 带进页面。
 */
export interface IContextPreview {
	readonly memberId: string;
	readonly memberName: string;
	/** 运行时生成这份预览的时刻，epoch ms。 */
	readonly generatedAt: number;
	readonly items: readonly IContextPreviewItem[];
	readonly tools: readonly IFunctionTool[];
	/** 和 tools 一一对应的估算 token，展开工具列表时逐项显示。 */
	readonly toolTokens: readonly number[];
	readonly toolsTokens: number;
	readonly totalTokens: number;
	readonly params: Record<string, unknown>;
}

/** 拼预览。requestBase 是正常请求里除 input、tools 以外的参数。 */
export function describeContextPreview(
	memberId: string, memberName: string, generatedAt: number,
	requestBase: Omit<IModelRequest, 'input' | 'tools'>, input: readonly IContextPreviewInput[], tools: readonly IFunctionTool[],
): IContextPreview {
	const body = requestBody({ ...requestBase, input: input.map(item => item.value), tools });
	const { input: _input, tools: _tools, ...params } = body;
	const items = input.map((item): IContextPreviewItem => ({ value: item.value, kind: item.kind, tokens: estimateItemTokens(item.estimateValue) }));
	const toolTokens = tools.map(tool => estimateItemTokens(tool));
	const toolsTokens = toolTokens.reduce((sum, tokens) => sum + tokens, 0);
	return {
		memberId, memberName, generatedAt, items, tools, toolTokens, toolsTokens,
		totalTokens: toolsTokens + items.reduce((sum, item) => sum + item.tokens, 0),
		params,
	};
}
