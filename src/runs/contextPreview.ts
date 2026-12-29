import { requestBody, type IFunctionTool, type IModelRequest } from '../models/client.ts';
import type { ContextInputKind } from './context.ts';
import type { IMeasuredUsage, UsageBasis } from './optimizer.ts';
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
	/** 各项估算的合计（没有校准）。 */
	readonly totalTokens: number;
	/** 按上下文用量的口径算出来的合计：和成员页的上下文环同一条路、同一个数（见 Optimizer.measured）。 */
	readonly calibratedTokens: number;
	readonly contextWindow?: number;
	/** 这个合计是怎么算出来的（见 UsageBasis）。 */
	readonly calibrationBasis: UsageBasis;
	readonly params: Record<string, unknown>;
}

/** 拼预览。requestBase 是正常请求里除 input、tools 以外的参数。 */
export function describeContextPreview(
	memberId: string, memberName: string, generatedAt: number,
	requestBase: Omit<IModelRequest, 'input' | 'tools'>, input: readonly IContextPreviewInput[], tools: readonly IFunctionTool[], measured: IMeasuredUsage, contextWindow?: number,
): IContextPreview {
	const body = requestBody({ ...requestBase, input: input.map(item => item.value), tools });
	const { input: _input, tools: _tools, ...params } = body;
	const items = input.map((item): IContextPreviewItem => ({ value: item.value, kind: item.kind, tokens: estimateItemTokens(item.estimateValue) }));
	const toolTokens = tools.map(tool => estimateItemTokens(tool));
	const toolsTokens = toolTokens.reduce((sum, tokens) => sum + tokens, 0);
	const totalTokens = toolsTokens + items.reduce((sum, item) => sum + item.tokens, 0);
	// 校准值由调用方按上下文用量的口径算好传进来（见 Optimizer.measured）：这里不再自己折算，免得和成员页的环走岔。
	return { memberId, memberName, generatedAt, items, tools, toolTokens, toolsTokens, totalTokens, contextWindow, calibratedTokens: measured.tokens, calibrationBasis: measured.basis, params };
}
