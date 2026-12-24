import type OpenAI from 'openai';
import { errorMessage } from '../common/errors.ts';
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
		/** 开始输出了的项：没收到「响应完成」时，这些都要收完才算完整的回复。 */
		const started = new Set<number>();
		let completed: OpenAI.Responses.Response | undefined;
		/** 流已经开始读了：这之后 SDK 抛出来的不是 APIError 的错（如连接中途断开时 undici 的 terminated）都是读流时的连接问题。 */
		let reading = false;
		try {
			const stream = await client.responses.create(params, { signal, path: endpoint });
			reading = true;
			for await (const event of stream) {
				if ('output_index' in event) started.add(event.output_index);
				switch (event.type) {
					case 'response.output_item.added': {
						const item = event.item;
						if (item.type === 'reasoning') onOutput({ type: 'reasoning' });
						else if (item.type === 'message') onOutput({ type: 'text' });
						else if (item.type === 'function_call') onOutput({ type: 'call', name: item.name });
						break;
					}
					case 'response.output_text.delta':
						onDelta('text', event.delta);
						break;
					case 'response.reasoning_summary_text.delta':
					case 'response.reasoning_text.delta':
						onDelta('reasoning', event.delta);
						break;
					case 'response.output_item.done':
						outputs.set(event.output_index, event.item as unknown as IModelOutputItem);
						break;
					case 'response.completed':
						completed = event.response;
						break;
					case 'response.failed': {
						// 有的服务先返回 200，再在这里报错，原因开头带着状态码（「<400> …」）：带着的照状态码算能不能重试。
						const message = event.response.error?.message ?? '未知原因';
						const status = /^<(\d{3})>/.exec(message)?.[1];
						throw new ModelError('response_failed', `模型响应失败：${message}`, status === undefined || retryableStatus(Number(status)), event.response.error?.code);
					}
					case 'response.incomplete':
						throw new ModelError('response_incomplete', `模型响应不完整：${event.response.incomplete_details?.reason ?? '未知原因'}`, true);
					case 'error':
						throw new ModelError('stream_error', `模型服务报错：${event.message}`, true, event.code);
				}
			}
		} catch (error) {
			throw normalizeError(sdk, error, signal, reading);
		}
		// SDK 遇到中止时不报错，只是结束流：已经输出完的几项不能当作完整的回复。
		signal.throwIfAborted();
		const output = outputs.size > 0
			? [...outputs.entries()].sort(([left], [right]) => left - right).map(([, item]) => item)
			: (completed?.output ?? []) as unknown as IModelOutputItem[];
		// 有些兼容服务不发 response.completed：开始输出的每一项都收完了就接受。有一项没收完是连接没报错就断了，不交回半截回复。
		if (!completed && (output.length === 0 || [...started].some(index => !outputs.has(index)))) throw new ModelError('stream_incomplete', '模型输出中途断开', true);
		// 响应正常结束但没有任何能给成员或用户看的内容（正文为空、没有工具调用；只有思考也算）：按可重试错误处理，
		// 让上层重试；重试用完还是空就报错，不要静默结束成一条「空回复」。
		if (!hasVisibleOutput(output)) throw new ModelError('empty_response', '模型返回了空回复：既没有正文也没有工具调用', true);
		const usage = completed?.usage;
		return {
			output,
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

/** 有没有能给人看的内容：非空的正文，或者一次工具调用。只有思考不算。 */
function hasVisibleOutput(output: readonly IModelOutputItem[]): boolean {
	return output.some(item => {
		if (item.type === 'function_call') return true;
		if (item.type !== 'message') return false;
		const content = (item as { content?: readonly { type?: string; text?: string }[] }).content ?? [];
		return content.some(part => (part.type === 'input_text' || part.type === 'output_text') && (part.text ?? '').trim() !== '');
	});
}
