import { requestBody, type IFunctionTool, type IModelRequest } from '../models/client.ts';
import type { ContextInputKind } from './context.ts';
import { estimateItemTokens, estimateTokens } from './tokens.ts';

/** 上下文预览的一项：实际会发给上游的原值，来源类型，和估算 token。展示用的说明由网页端生成。 */
export interface IContextPreviewItem {
	readonly value: unknown;
	readonly kind: ContextInputKind;
	readonly tokens: number;
}

/** 拼预览时每一项的原值和来源类型；input 和 kind 一一对应。 */
export interface IContextPreviewInput {
	readonly value: object;
	readonly kind: ContextInputKind;
	/** 估算 token 用的原值。materialize 只影响展示，不影响估算，所以和 value 可能不同。 */
	readonly estimateValue: object;
}

/**
 * “现在如果请求一次，会发给上游什么”。它由正常请求前的同一份上下文拼出来，
 * 但不创建请求、不调用模型、不写时间线；图片在 value 里换成占位，避免把 base64 带进页面。
 */
export interface IContextPreview {
	readonly memberId: string;
	readonly memberName: string;
	/** 运行时生成这份预览的时刻，epoch ms。 */
	readonly generatedAt: number;
	readonly items: readonly IContextPreviewItem[];
	readonly tools: readonly IFunctionTool[];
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
	const items = input.map((item): IContextPreviewItem => ({ value: redactImages(item.value), kind: item.kind, tokens: estimateItemTokens(item.estimateValue) }));
	const toolsTokens = estimateTokens(tools);
	return {
		memberId, memberName, generatedAt, items, tools, toolsTokens,
		totalTokens: toolsTokens + items.reduce((sum, item) => sum + item.tokens, 0),
		params,
	};
}

/** 图片内容换成占位，写明类型和大小；资源引用也换成短说明。 */
function redactImages(item: object): unknown {
	return JSON.parse(JSON.stringify(item, (key, value: unknown) => {
		if (key !== 'image_url' || typeof value !== 'string') return value;
		if (value.startsWith('resource:')) return `[图片：${value.slice('resource:'.length)}]`;
		if (!value.startsWith('data:')) return value;
		const comma = value.indexOf(',');
		const type = value.slice(5, value.indexOf(';'));
		return `[图片 ${type}，${((value.length - comma - 1) * 3 / 4 / 1024).toFixed(1)} KB]`;
	})) as unknown;
}
