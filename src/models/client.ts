import type OpenAI from 'openai';
import { errorMessage } from '../common/errors.ts';
import { hasRefusal, messageText } from './messageContent.ts';
import { apiEndpoint, type EndpointMode } from './endpoint.ts';
import { clipEnd } from '../common/text.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';

/** openai 包用到时再加载：启动时加载要七八十毫秒，测试模型和没配模型时用不上。 */
type OpenAIModule = typeof import('openai').default;

/** 报错里服务给的说明最多留多少字。 */
const ERROR_CHARS = 500;

/** 模型请求失败。retryable 表示按重试规则可以再试。 */
export class ModelError extends Error {
	readonly code: string;
	readonly retryable: boolean;

	/** 只在上游明确拒绝过长输入时为真。普通参数错误、限流和连接中断不应改变分段。 */
	readonly inputTooLong: boolean;

	constructor(code: string, message: string, retryable: boolean, upstreamCode?: string | null) {
		super(message);
		this.code = code;
		this.retryable = retryable;
		this.inputTooLong = inputTooLong(code, upstreamCode, message);
	}
}

/** 兼容服务有的只返回错误码，有的只返回说明。HTTP 200 后的流式错误也可能带状态码。 */
function inputTooLong(code: string, upstreamCode: string | null | undefined, message: string): boolean {
	const overflow = /\b(?:context_length_exceeded|context_window_exceeded|input_length_exceeded|input_too_long|prompt_too_long)\b/i;
	if (overflow.test(code)) return true;
	if (code === 'response_failed' || code === 'stream_error') {
		const status = /<(\d{3})>/.exec(message)?.[1];
		if (status && !['400', '413', '422'].includes(status)) return false;
	} else if (!['http_400', 'http_413', 'http_422'].includes(code)) return false;
	if (overflow.test(upstreamCode ?? '') || overflow.test(message)) return true;
	// 内容大小、输出参数超限等错误同样会提到长度，不能只看状态码或单独的 exceeded。
	if (/max_(?:output|completion)_tokens|max_tokens/i.test(message) && !/requested|resulted in/i.test(message)) return false;
	return /\b(?:input|prompt|context)(?: (?:length|window))? (?:is )?too long\b/i.test(message)
		|| /\b(?:context (?:length|window) (?:is )?exceeded|maximum context length (?:is|of) \d+)/i.test(message)
		|| /\b(?:exceeds?|exceeded) (?:the )?(?:model['’]s )?(?:maximum )?context (?:length|window)/i.test(message)
		|| /(?:输入|提示词|上下文)(?:长度|窗口)?(?:过长|超限)|(?:输入长度|上下文(?:长度|窗口)?)(?:超出|超过|已超过)|(?:超出|超过)(?:模型的?)?上下文(?:长度|窗口)/.test(message);
}

export interface IFunctionTool {
	readonly type: 'function';
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly strict: false;
}

export interface IModelRequest {
	readonly connection: { readonly baseUrl: string; readonly apiKey: string; readonly endpointMode?: EndpointMode };
	readonly model: string;
	readonly reasoningEffort: string | null;
	/** 一次回复最多多少 token；没写时不发，按服务商的默认值。 */
	readonly maxOutputTokens?: number;
	readonly promptCacheKey: string;
	readonly input: readonly object[];
	readonly tools: readonly IFunctionTool[];
	/** 压缩请求用：不让模型调用工具，并用 JSON 格式约束输出。 */
	readonly toolChoice?: 'none';
	readonly textFormat?: Record<string, unknown>;
}

export interface IModelUsage {
	readonly inputTokens: number;
	readonly cachedTokens: number;
	readonly outputTokens: number;
}

export interface IModelResponse {
	readonly output: readonly IModelOutputItem[];
	readonly usage: IModelUsage | undefined;
	/** 仅记录响应的结构，不能包含正文、思考、工具参数或请求凭据。 */
	readonly diagnostics?: {
		readonly completed: boolean;
		readonly doneItems: number;
		readonly finalItems: number | null;
		readonly messages: number;
		readonly reasoning: number;
		readonly calls: number;
		readonly refusals: number;
		readonly textLength: number;
	};
}

export type DeltaListener = (kind: 'text' | 'reasoning', delta: string) => void;

/** 模型开始输出的一项：思考、文字，或者工具调用和工具名。 */
export type ModelOutputStart = { readonly type: 'reasoning' } | { readonly type: 'text' } | { readonly type: 'call'; readonly name: string };

/** 模型开始输出一项时调用；有的服务不说，就一次也不调用。 */
export type OutputListener = (output: ModelOutputStart) => void;

/** 调一次模型。测试里换成假的实现。 */
export interface IModelClient {
	respond(request: IModelRequest, signal: AbortSignal, onDelta: DeltaListener, onOutput: OutputListener): Promise<IModelResponse>;
}

/** 通过 openai SDK 调 Responses API，流式、不在服务端保存（store=false）。 */
export class OpenAIModelClient implements IModelClient {
	private cached: { key: string; client: OpenAI } | undefined;

	async respond(request: IModelRequest, signal: AbortSignal, onDelta: DeltaListener, onOutput: OutputListener): Promise<IModelResponse> {
		const sdk = (await import('openai')).default;
		// 地址按配置算成完整地址，按请求传进去：SDK 见到绝对地址就直接用，不再拼 /responses，
		// 所以不用 /v1/responses 这一套的服务也能配（见 endpoint.ts）。
		const endpoint = apiEndpoint(request.connection.baseUrl, request.connection.endpointMode ?? 'auto');
		const client = this.clientFor(sdk, endpoint, request.connection.apiKey);
		const params = requestBody(request) as unknown as OpenAI.Responses.ResponseCreateParamsStreaming;
		const outputs = new Map<number, IModelOutputItem>();
		// 记下每个已开始的输出项。逐项结束事件和最终响应都能提供完整项。
		const started = new Map<number, string | undefined>();
		const streamedContent = new Set<number>();
		let completed: OpenAI.Responses.Response | undefined;
		/** 流已经开始读了：这之后 SDK 抛出来的不是 APIError 的错（如连接中途断开时 undici 的 terminated）都是读流时的连接问题。 */
		let reading = false;
		try {
			const stream = await client.responses.create(params, { signal, path: endpoint });
			reading = true;
			for await (const event of stream) {
				if ('output_index' in event && !started.has(event.output_index)) started.set(event.output_index, undefined);
				switch (event.type) {
					case 'response.output_item.added': {
						const item = event.item;
						started.set(event.output_index, item.type);
						if (item.type === 'reasoning') onOutput({ type: 'reasoning' });
						else if (item.type === 'message') onOutput({ type: 'text' });
						else if (item.type === 'function_call') onOutput({ type: 'call', name: item.name });
						break;
					}
					case 'response.function_call_arguments.delta':
					case 'response.function_call_arguments.done':
						started.set(event.output_index, 'function_call');
						if ((event.type === 'response.function_call_arguments.delta' ? event.delta : event.arguments).trim()) streamedContent.add(event.output_index);
						break;
					case 'response.refusal.delta':
					case 'response.output_text.delta':
						started.set(event.output_index, 'message');
						if (event.delta.trim()) streamedContent.add(event.output_index);
						onDelta('text', event.delta);
						break;
					case 'response.reasoning_summary_text.delta':
					case 'response.reasoning_text.delta':
						started.set(event.output_index, 'reasoning');
						onDelta('reasoning', event.delta);
						break;
					case 'response.output_item.done': {
						const item = event.item as unknown as IModelOutputItem;
						outputs.set(event.output_index, mergeItem(outputs.get(event.output_index), item));
						break;
					}
					case 'response.completed':
					case 'response.failed':
					case 'response.incomplete':
						checkResponse(event);
						completed = event.response;
						break;
					case 'error':
						throw new ModelError('stream_error', `模型服务报错：${event.message}`, true, event.code);
				}
			}
		} catch (error) {
			throw normalizeError(sdk, error, signal, reading);
		}
		// SDK 遇到中止时不报错，只是结束流：已经输出完的几项不能当作完整的回复。
		signal.throwIfAborted();
		const output = completeOutput(started, streamedContent, outputs, completed);
		const messages = output.filter(item => item.type === 'message');
		const usage = completed?.usage;
		return {
			output,
			diagnostics: {
				completed: !!completed, doneItems: outputs.size, finalItems: completed?.output?.length ?? null,
				messages: messages.length, reasoning: output.filter(item => item.type === 'reasoning').length,
				calls: output.filter(item => item.type === 'function_call').length,
				refusals: messages.filter(item => hasRefusal(item['content'])).length,
				textLength: messages.reduce((size, item) => size + messageText(item['content']).trim().length, 0),
			},
			usage: usage && {
				inputTokens: usage.input_tokens,
				cachedTokens: usage.input_tokens_details?.cached_tokens ?? 0,
				outputTokens: usage.output_tokens,
			},
		};
	}

	private clientFor(sdk: OpenAIModule, endpoint: string, apiKey: string): OpenAI {
		const key = `${endpoint}\n${apiKey}`;
		if (this.cached?.key !== key) {
			// baseURL 只用来兜底：每次请求都传完整的绝对地址（path），这里取源站就够了。
			this.cached = { key, client: new sdk({ baseURL: new URL(endpoint).origin, apiKey, maxRetries: 0 }) };
		}
		return this.cached.client;
	}
}

/** 发给上游的请求体，不含地址和 key。 */
export function requestBody(request: IModelRequest): Record<string, unknown> {
	return {
		model: request.model,
		input: request.input,
		stream: true,
		store: false,
		// 没有工具时（测试模型）不发：有的兼容服务不接受空的工具列表。
		...(request.tools.length > 0 ? { tools: request.tools, parallel_tool_calls: true } : {}),
		include: ['reasoning.encrypted_content'],
		stream_options: { include_obfuscation: false },
		prompt_cache_key: request.promptCacheKey,
		...(request.maxOutputTokens ? { max_output_tokens: request.maxOutputTokens } : {}),
		...(request.reasoningEffort ? { reasoning: { effort: request.reasoningEffort, summary: 'concise' } } : {}),
		...(request.toolChoice ? { tool_choice: request.toolChoice } : {}),
		...(request.textFormat ? { text: { format: request.textFormat } } : {}),
	};
}

function normalizeError(sdk: OpenAIModule, error: unknown, signal: AbortSignal, reading: boolean): unknown {
	if (error instanceof ModelError || signal.aborted || error instanceof sdk.APIUserAbortError) return error;
	if (error instanceof sdk.APIConnectionTimeoutError) return new ModelError('timeout', '请求模型超时', true);
	if (error instanceof sdk.APIConnectionError) return new ModelError('network', `连接模型服务失败：${clipEnd(error.message, ERROR_CHARS)}`, true);
	if (error instanceof sdk.APIError) {
		// 流里的 error 事件（或带 error 字段的事件）：SDK 抛出来的 APIError 没有状态码，原因就是服务在流里报的错，照流里的报错算，能重试。
		if (error.status === undefined) return new ModelError('stream_error', `模型服务报错：${clipEnd(error.message, ERROR_CHARS)}`, true, error.code);
		const status = error.status;
		const retryable = retryableStatus(status);
		// SDK 的说明开头已经写了状态码（「401 Incorrect API key」），没有内容时写「401 status code (no body)」：去掉，不写两遍。
		const detail = error.message.replace(new RegExp(`^${status} (status code \\(no body\\)$)?`), '');
		return new ModelError(`http_${status}`, detail ? `模型服务返回 ${status}：${clipEnd(detail, ERROR_CHARS)}` : `模型服务返回 ${status}`, retryable, error.code);
	}
	// 流读了一半连接断了（如网关重启，SDK 直接抛出 undici 的 terminated），或者流里的数据坏了：都算连接中断，能重试。
	if (reading) return new ModelError('network', `连接模型服务中断：${clipEnd(errorMessage(error), ERROR_CHARS)}`, true);
	return new ModelError('unknown', `调用模型出错：${clipEnd(errorMessage(error), ERROR_CHARS)}`, false);
}

/** 408、409、429 和 5xx 能重试；其他 4xx 是请求本身的问题，再发一次还是一样。 */
function retryableStatus(status: number): boolean {
	return [408, 409, 429].includes(status) || status >= 500;
}

type EndEvent = OpenAI.Responses.ResponseCompletedEvent | OpenAI.Responses.ResponseFailedEvent | OpenAI.Responses.ResponseIncompleteEvent;

/** 兼容服务可能在 completed 事件中报告失败。只有正常结束的响应才可以执行其中的调用。 */
function checkResponse({ type, response }: EndEvent): void {
	if (type === 'response.failed' || response?.status === 'failed' || response?.error) {
		// 有的服务先返回 200，再在这里报错，原因开头带着状态码（「<400> …」）。
		const message = response?.error?.message ?? '未知原因';
		const status = /^<(\d{3})>/.exec(message)?.[1];
		throw new ModelError('response_failed', `模型响应失败：${message}`, status === undefined || retryableStatus(Number(status)), response?.error?.code);
	}
	if (type === 'response.incomplete' || response?.incomplete_details || (response?.status && response.status !== 'completed')) {
		const reason = response?.incomplete_details?.reason ?? response?.status ?? '未知原因';
		throw new ModelError('response_incomplete', `模型响应不完整：${reason}`, reason !== 'content_filter');
	}
	if (!response) throw incompleteStream();
}

function incompleteStream(): ModelError {
	return new ModelError('stream_incomplete', '模型输出中途断开', true);
}

/** 有的网关只在逐项事件里给出正文、phase 或加密思考，另一些只在最终列表补齐。 */
function mergeItem(previous: IModelOutputItem | undefined, item: IModelOutputItem): IModelOutputItem {
	if (!item || typeof item.type !== 'string' || !item.type) throw incompleteStream();
	if (!previous) return item;
	if (item.type !== previous.type) throw incompleteStream();
	// 同一位置的工具调用必须一致，冲突时不能把任何一份交给执行器。
	if (item.type === 'function_call' && (item['call_id'] !== previous['call_id'] || item['name'] !== previous['name']
		|| item['arguments'] !== previous['arguments'])) throw incompleteStream();
	const merged = { ...previous, ...item };
	if (item.type === 'message') {
		if (!messageText(item['content']).trim() && messageText(previous['content']).trim()) merged['content'] = previous['content'];
		if (item['phase'] == null && previous['phase']) merged['phase'] = previous['phase'];
	}
	if (item.type === 'reasoning') {
		// store=false 时 SDK 要求回传 output_item.done 中的完整加密思考。
		if (previous['encrypted_content']) merged['encrypted_content'] = previous['encrypted_content'];
		if (Array.isArray(item['summary']) && !item['summary'].length && previous['summary']) merged['summary'] = previous['summary'];
	}
	return merged;
}

/** 按 output_index 合并两个来源。只收到完整的思考、空消息或明确完成的空数组也能正常结束。 */
function completeOutput(
	started: ReadonlyMap<number, string | undefined>, streamedContent: ReadonlySet<number>,
	done: ReadonlyMap<number, IModelOutputItem>, completed?: OpenAI.Responses.Response,
): IModelOutputItem[] {
	const final = completed?.output as unknown as IModelOutputItem[] | undefined;
	if (final !== undefined && !Array.isArray(final)) throw incompleteStream();
	if (!done.size && !final && completed?.status !== 'completed') throw incompleteStream();
	const items = new Map(done);
	// 部分兼容服务的最终列表省略逐项已交付的思考。保留这些项，后续消息和调用仍按原顺序对齐。
	let position = 0;
	for (const item of final ?? []) {
		while (item?.type !== 'reasoning' && done.get(position)?.type === 'reasoning') position++;
		items.set(position, mergeItem(done.get(position), item));
		position++;
	}
	// 兼容省略 completed 的服务，但不能把未收完的正文或调用当成静默结束。
	for (const [index, type] of started) {
		if (!items.has(index) || (type && items.get(index)?.type !== type)) throw incompleteStream();
	}
	const calls = new Set<string>();
	for (const [index, item] of items) {
		if (!Number.isSafeInteger(index) || index < 0) throw incompleteStream();
		if (['message', 'function_call', 'reasoning'].includes(item.type) && item['status'] != null && item['status'] !== 'completed') throw incompleteStream();
		if (item.type === 'message') {
			if (!Array.isArray(item['content']) || (streamedContent.has(index) && !messageText(item['content']).trim())) throw incompleteStream();
		}
		if (item.type !== 'function_call') continue;
		const id = item['call_id'];
		if (typeof id !== 'string' || !id.trim() || calls.has(id) || typeof item['name'] !== 'string' || !item['name'].trim()
			|| typeof item['arguments'] !== 'string') throw incompleteStream();
		// 兼容没有参数时的空串。JSON 中断时整轮都不能执行，完整参数的业务校验仍由工具负责。
		if (item['arguments'].trim()) {
			try { JSON.parse(item['arguments']); } catch { throw incompleteStream(); }
		} else if (streamedContent.has(index)) throw incompleteStream();
		calls.add(id);
	}
	return [...items].sort(([left], [right]) => left - right).map(([, item]) => item);
}
