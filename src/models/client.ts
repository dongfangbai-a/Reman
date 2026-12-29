import { cacheDiagnostic, cacheUsage, reportedTokens, type ICacheDiagnostic, type ICacheUsage } from './promptCache.ts';
import type OpenAI from 'openai';
import { AsyncLocalStorage } from 'node:async_hooks';
import { classifyFailure, failureSummary, safeHttpStatus, safeIdentifier, type FailureCategory, type FailureEvidence, type FailureSource, type RetryDecision, type TransportDiagnostics } from './failures.ts';
import { networkCode, observeFetch } from './transport.ts';
import { hasRefusal, messageText } from './messageContent.ts';
import { apiEndpoint, type EndpointMode } from './endpoint.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';

/** openai 包用到时再加载：启动时加载要七八十毫秒，测试模型和没配模型时用不上。 */
type OpenAIModule = typeof import('openai').default;

const SERVICE_TIERS = ['auto', 'default', 'flex', 'scale', 'priority', 'fast', 'ultrafast'] as const;
export type ReportedServiceTier = typeof SERVICE_TIERS[number];

/** 只存协议档位，不把兼容服务任意返回的文本写进诊断。 */
function reportedTier(value: unknown): ReportedServiceTier | undefined {
	return SERVICE_TIERS.find(tier => tier === value);
}

/** 接入层保留结构化证据。内部整理错误可提供本地生成的说明。 */
export class ModelError extends Error {
	readonly evidence: FailureEvidence;
	readonly category: FailureCategory;
	readonly retryable: boolean;
	readonly inputTooLong: boolean;
	readonly basis: string;

	readonly code: string;
	readonly usage?: IModelUsage;
	readonly retryDecision?: RetryDecision;
	readonly responseServiceTier?: ReportedServiceTier;

	constructor(code: string, message: string, evidence?: FailureEvidence | false, usage?: IModelUsage, retryDecision?: RetryDecision, responseServiceTier?: ReportedServiceTier) {
		super(message);
		this.code = code;
		this.usage = usage;
		this.retryDecision = retryDecision;
		this.responseServiceTier = responseServiceTier;
		this.evidence = evidence || { source: 'local' };
		const classification = classifyFailure(this.evidence);
		this.category = classification.category;
		this.basis = classification.basis;
		this.inputTooLong = this.category === 'input_limit';
		this.retryable = classification.maxRetries > 0 && this.evidence.retryAllowed !== false;
	}
}

function remoteError(code: string, evidence: FailureEvidence, usage?: IModelUsage, responseServiceTier?: ReportedServiceTier): ModelError {
	return new ModelError(code, failureSummary(evidence), evidence, usage, undefined, responseServiceTier);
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
	/** 省略表示不指定上游服务档位。 */
	readonly serviceTier?: 'priority';
	/** 一次回复最多多少 token；没写时不发，按服务商的默认值。 */
	readonly maxOutputTokens?: number;
	readonly promptCacheKey: string;
	/** 只请求上游比较缓存，不接续上轮会话。 */
	readonly comparisonResponseId?: string;
	readonly input: readonly object[];
	readonly tools: readonly IFunctionTool[];
	readonly toolChoice?: 'none';
}

export interface IModelUsage extends ICacheUsage {
	readonly inputTokens?: number;
	readonly cachedTokens?: number;
	readonly outputTokens?: number;
	/** 生成输出中的思考明细；上游未报告时不要推算。 */
	readonly reasoningTokens?: number;
}

export interface IModelResponse {
	/** 本次尝试的首个输出信号至成功完成事件。无法可靠计时时不提供。 */
	readonly outputDurationMs?: number;
	/** 供应商上报的服务档位；不从请求反推。 */
	readonly serviceTier?: ReportedServiceTier;
	readonly transport?: TransportDiagnostics;
	/** 成功重试的尝试详情可用它与网关核对，绝不是用来比较缓存的响应 ID。 */
	readonly providerRequestId?: string;
	/** 仅供运行时在内存中关联同一成员的压缩请求，不进入日志或时间线。 */
	readonly responseId?: string;
	readonly supportsCacheComparison?: boolean;
	readonly cacheDiagnostic?: ICacheDiagnostic;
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

/** 模型开始输出的一项。兼容流可能只给函数参数增量，此时尚不知道工具名。 */
export type ModelOutputStart = { readonly type: 'reasoning' } | { readonly type: 'text' } | { readonly type: 'call'; readonly name?: string };

/** 开始输出一项时调用；没有 added 时用该项的首个有效增量兜底。 */
export type OutputListener = (output: ModelOutputStart) => void;

/** 只传 SDK 序列化后的 JSON 字符串，绝不传 URL 或 HTTP 请求头。测试客户端可以只报告长度。 */
type BodyObserver = (bytes: number, body?: string) => void;

/** 调一次模型。测试里换成假的实现。 */
export interface IModelClient {
	respond(request: IModelRequest, signal: AbortSignal, onDelta: DeltaListener, onOutput: OutputListener, onBodyBytes?: BodyObserver): Promise<IModelResponse>;
}

// 同一批到达的事件只能量到本地解析时间。忽略极短的观测窗口，不根据模型或速度设上限。
const MIN_OUTPUT_DURATION_MS = 50;

/** 通过 openai SDK 调 Responses API，流式、不在服务端保存（store=false）。 */
export class OpenAIModelClient implements IModelClient {
	private cached: { key: string; client: OpenAI } | undefined;
	private readonly attempt = new AsyncLocalStorage<{ observe?: BodyObserver; trace: TransportDiagnostics }>();

	private readonly timeout: number | undefined;
	private readonly now: () => number;

	constructor(timeout?: number, now: () => number = () => performance.now()) {
		this.timeout = timeout;
		this.now = now;
	}

	async respond(request: IModelRequest, signal: AbortSignal, onDelta: DeltaListener, onOutput: OutputListener, onBodyBytes?: BodyObserver): Promise<IModelResponse> {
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
		// 计时只属于一次实际发送。计入思考和工具；首个 SSE 包、响应头、逐项 done 都不是起点。
		let firstOutputAt: number | undefined;
		let completedAt: number | undefined;
		let reasoningStarted = false;
		// 与计时共用首个有效信号。未收到 added 时每项也只通知一次，不在每个增量上发活动。
		const announced = new Set<number>();
		const startItem = (index: number, output: ModelOutputStart) => {
			announced.add(index);
			firstOutputAt ??= this.now();
			if (output.type === 'reasoning') reasoningStarted = true;
			onOutput(output);
		};
		let completed: OpenAI.Responses.Response | undefined;
		let serviceTier: ReportedServiceTier | undefined;
		/** 流已经开始读了：这之后 SDK 抛出来的不是 APIError 的错（如连接中途断开时 undici 的 terminated）都是读流时的连接问题。 */
		let transport: Omit<FailureEvidence, 'source'> = {};
		let reading = false;
		let afterCompleted = false;
		let recoveredCode: string | undefined;
		const trace: TransportDiagnostics = { responseHeadersReceived: false, firstEventReceived: false, outputStarted: false, completedReceived: false };
		const failure = (error: unknown) => {
			const normalized = normalizeError(sdk, error, signal, reading, transport);
			if (signal.aborted || !(normalized instanceof ModelError)) return normalized;
			// APIError.code 是服务商报告的业务码，不能混入网络证据。
			const cause = error instanceof sdk.APIConnectionError ? error.cause : error instanceof sdk.APIError || error instanceof ModelError ? undefined : error;
			const evidence = { ...normalized.evidence, transport: { ...trace, transportErrorCode: networkCode(cause) ?? trace.transportErrorCode } };
			return remoteError(normalized.code, evidence, normalized.usage, normalized.responseServiceTier ?? serviceTier);
		};
		try {
			const send = () => client.responses.create(params, { signal, path: endpoint, __streamMode: 'events', __synthesizeEventData: true }).withResponse();
			const { data: stream, response } = await this.attempt.run({ observe: onBodyBytes, trace }, send);
			transport = transportEvidence(response.status, response.headers);
			reading = true;
			for await (const raw of stream) {
				trace.firstEventReceived = true;
				if (completed) afterCompleted = true;
				const envelope = raw as unknown as { event?: string; data?: unknown };
				const data = recordOf(envelope.data);
				serviceTier = reportedTier(responseData(data)?.['service_tier']) ?? serviceTier;
				const dataType = typeof data['type'] === 'string' ? data['type'] : undefined;
				const type = streamEventType(envelope.event, dataType);
				const event = (type === dataType ? data : { ...data, type }) as unknown as OpenAI.Responses.ResponseStreamEvent;
				if (event.type === 'error' || (data['error'] && !isEndEvent(event))) {
					const response = responseData(data);
					throw remoteError('stream_error', withTransport(transport, streamEvidence('event.error', data, response)), responseUsage(response?.['usage']));
				}
				if ('output_index' in event) {
					trace.outputStarted = true;
					if (!started.has(event.output_index)) started.set(event.output_index, undefined);
				}
				switch (event.type) {
					case 'response.output_item.added': {
						const item = event.item;
						started.set(event.output_index, item.type);
						if (item.type === 'reasoning') startItem(event.output_index, { type: 'reasoning' });
						else if (item.type === 'message') startItem(event.output_index, { type: 'text' });
						else if (item.type === 'function_call') startItem(event.output_index, { type: 'call', name: item.name });
						break;
					}
					case 'response.function_call_arguments.delta':
					case 'response.function_call_arguments.done':
						started.set(event.output_index, 'function_call');
						if ((event.type === 'response.function_call_arguments.delta' ? event.delta : event.arguments).trim()) {
							if (event.type === 'response.function_call_arguments.delta' && !announced.has(event.output_index)) startItem(event.output_index, { type: 'call' });
							streamedContent.add(event.output_index);
						}
						break;
					case 'response.refusal.delta':
					case 'response.output_text.delta':
						started.set(event.output_index, 'message');
						if (event.delta.trim()) {
							if (!announced.has(event.output_index)) startItem(event.output_index, { type: 'text' });
							streamedContent.add(event.output_index);
						}
						onDelta('text', event.delta);
						break;
					case 'response.reasoning_summary_text.delta':
					case 'response.reasoning_text.delta':
						if (!announced.has(event.output_index) && typeof event.delta === 'string' && event.delta.trim()) {
							startItem(event.output_index, { type: 'reasoning' });
						}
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
						if (event.type === 'response.completed') {
							trace.completedReceived = true;
							if (firstOutputAt !== undefined) completedAt ??= this.now();
						}
						checkResponse(event, data, transport);
						completed = event.response;
						if (Array.isArray(completed.output) && completed.output.length) trace.outputStarted = true;
						break;
				}
			}
		} catch (error) {
			// 只容忍已明确成功后的读流断连。不能靠宽泛的 stream.interrupted、
			// 诊断通道或错误文案判成功：解析失败、后续事件、用户取消仍按原路径处理。
			if (signal.aborted || completed?.status !== 'completed' || afterCompleted || (!outputs.size && !Array.isArray(completed.output))
				|| error instanceof sdk.APIError || error instanceof ModelError) throw failure(error);
			recoveredCode = networkCode(error);
			if (!recoveredCode || !streamDisconnects.has(recoveredCode)) throw failure(error);
			trace.transportErrorCode = recoveredCode;
		}
		// SDK 遇到中止时不报错，只是结束流：已经输出完的几项不能当作完整的回复。
		signal.throwIfAborted();
		let output: IModelOutputItem[];
		try { output = completeOutput(started, streamedContent, outputs, completed); }
		catch (error) { throw failure(error); }
		if (recoveredCode) trace.recoveredAfterCompleted = true;
		const messages = output.filter(item => item.type === 'message');
		const usage = responseUsage(completed?.usage);
		const reasoning = output.filter(item => item.type === 'reasoning').length;
		// 不能把未观测到的思考用量摊进正文的几秒钟。统计缺失不影响原始用量。
		const hiddenReasoning = !reasoningStarted && (reasoning > 0 || (usage?.reasoningTokens ?? 0) > 0);
		const duration = firstOutputAt !== undefined && completedAt !== undefined ? completedAt - firstOutputAt : 0;
		return {
			output, usage, transport: { ...trace },
			...(!hiddenReasoning && duration >= MIN_OUTPUT_DURATION_MS && { outputDurationMs: Math.round(duration) }),
			providerRequestId: transport.requestId && !transport.requestId.includes(request.connection.apiKey) ? transport.requestId : undefined,
			diagnostics: {
				completed: !!completed, doneItems: outputs.size, finalItems: completed?.output?.length ?? null,
				messages: messages.length, reasoning,
				calls: output.filter(item => item.type === 'function_call').length,
				refusals: messages.filter(item => hasRefusal(item['content'])).length,
				textLength: messages.reduce((size, item) => size + messageText(item['content']).trim().length, 0),
			},
			...(serviceTier !== undefined && { serviceTier }),
			responseId: safeIdentifier(completed?.id),
			supportsCacheComparison: !!completed?.prompt_cache_options || reportedTokens(completed?.usage?.input_tokens_details?.cache_write_tokens) !== undefined,
			cacheDiagnostic: cacheDiagnostic(completed?.prompt_cache_diagnostics),
		};
	}

	private clientFor(sdk: OpenAIModule, endpoint: string, apiKey: string): OpenAI {
		const key = `${endpoint}\n${apiKey}`;
		if (this.cached?.key !== key) {
			// baseURL 只用来兜底：每次请求都传完整的绝对地址（path），这里取源站就够了。
			this.cached = { key, client: new sdk({ baseURL: new URL(endpoint).origin, apiKey, maxRetries: 0, logLevel: 'off', timeout: this.timeout,
				fetch: (input, init) => {
					const current = this.attempt.getStore();
					const observe = current?.observe;
					if (observe && typeof init?.body === 'string') {
						try { observe(Buffer.byteLength(init.body, 'utf8'), init.body); } catch { /* 诊断采集不影响发送。 */ }
					}
					const send = () => globalThis.fetch(input, init);
					return current ? observeFetch(current.trace, send) : send();
				},
			}) };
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
		...(request.comparisonResponseId && { prompt_cache_options: { comparison_response_id: request.comparisonResponseId } }),
		...(request.maxOutputTokens ? { max_output_tokens: request.maxOutputTokens } : {}),
		...(request.serviceTier && { service_tier: request.serviceTier }),
		...(request.reasoningEffort ? { reasoning: { effort: request.reasoningEffort, summary: 'concise' } } : {}),
		...(request.toolChoice ? { tool_choice: request.toolChoice } : {}),
	};
}

function recordOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function transportEvidence(status: unknown, headers?: Pick<Headers, 'get'>): Omit<FailureEvidence, 'source'> {
	const retry = headers?.get('x-should-retry');
	const retryAllowed = retry === 'true' ? true : retry === 'false' ? false : undefined;
	return {
		httpStatus: safeHttpStatus(status), requestId: safeIdentifier(headers?.get('x-request-id')),
		retryAllowed, retrySource: retryAllowed === undefined ? undefined : 'header.x-should-retry',
		retryAfter: headers?.get('retry-after') ?? undefined,
	};
}

function streamEvidence(source: FailureSource, envelope: Record<string, unknown>, response?: Record<string, unknown>): FailureEvidence {
	const layers = response ? [
		[recordOf(response['error']), `${source}.error`], [response, `${source}.response`],
		[recordOf(envelope['error']), `${source}.event.error`], [envelope, `${source}.event`],
	] as const : [[recordOf(envelope['error']), `${source}.error`], [envelope, source]] as const;
	const identifiers = (key: 'code' | 'type') => layers.flatMap(([layer, path]) => {
		// SSE 事件名是路由字段。
		const value = key === 'type' && layer === envelope && source !== 'sdk.http' && source !== 'sdk.stream'
			&& (response !== undefined || layer[key] === 'error') ? undefined : safeIdentifier(layer[key]);
		return value === undefined ? [] : [{ value, source: `${path}.${key}` }];
	});
	const codes = identifiers('code');
	const types = identifiers('type');
	const statuses = layers.flatMap(([layer, path]) => ['http_status', 'status_code'].flatMap(key => {
		const status = safeHttpStatus(layer[key]);
		return status === undefined ? [] : [{ status, source: `${path}.${key}` }];
	}));
	const retries = layers.flatMap(([layer, path]) => typeof layer['retryable'] === 'boolean'
		? [{ allowed: layer['retryable'], source: `${path}.retryable` }] : []);
	const status = statuses.find(item => item.status >= 400) ?? statuses[0];
	const retry = retries.find(item => !item.allowed) ?? retries[0];
	return {
		source, code: codes[0]?.value, codeSource: codes[0]?.source, type: types[0]?.value, typeSource: types[0]?.source,
		parameter: layers.map(([layer]) => safeIdentifier(layer['param'])).find(value => value !== undefined),
		upstreamStatus: status?.status, upstreamStatusSource: status?.source,
		responseId: safeIdentifier(response?.['id']),
		retryAllowed: retry?.allowed, retrySource: retry?.source,
		...(codes.length > 1 && { reportedCodes: codes }), ...(types.length > 1 && { reportedTypes: types }),
		...(statuses.some(item => item.status !== status?.status) && { reportedStatuses: statuses }),
		...(retries.length > 1 && { reportedRetries: retries }),
		...(retries.some(item => item.allowed !== retry?.allowed) && { conflictingRetry: true }),
	};
}

function withTransport(transport: Omit<FailureEvidence, 'source'>, evidence: FailureEvidence): FailureEvidence {
	const retryAllowed = transport.retryAllowed === false || evidence.retryAllowed === false ? false : evidence.retryAllowed ?? transport.retryAllowed;
	const retrySource = transport.retryAllowed === false ? transport.retrySource : evidence.retrySource ?? transport.retrySource;
	const retries = evidence.reportedRetries ?? (evidence.retryAllowed !== undefined && evidence.retrySource
		? [{ allowed: evidence.retryAllowed, source: evidence.retrySource }] : []);
	const reportedRetries = transport.retryAllowed !== undefined && transport.retrySource
		? [...retries, { allowed: transport.retryAllowed, source: transport.retrySource }] : retries;
	return { ...transport, ...evidence, retryAllowed, retrySource,
		...(reportedRetries.length > 1 && { reportedRetries }),
		conflictingRetry: reportedRetries.some(item => item.allowed !== retryAllowed) || undefined,
	};
}

function normalizeError(sdk: OpenAIModule, error: unknown, signal: AbortSignal, reading: boolean, transport: Omit<FailureEvidence, 'source'>): unknown {
	if (signal.aborted) return signal.reason;
	if (error instanceof ModelError) {
		return error.evidence.source === 'stream.interrupted' ? remoteError(error.code, withTransport(transport, error.evidence)) : error;
	}
	if (error instanceof sdk.APIUserAbortError) return remoteError('stopped', { source: 'sdk.abort', retryAllowed: false });
	if (error instanceof sdk.APIConnectionTimeoutError) return remoteError('timeout', { source: 'sdk.timeout' });
	if (error instanceof sdk.APIConnectionError) return remoteError('network', { source: 'sdk.connection' });
	if (error instanceof sdk.APIError) {
		const source = error.status === undefined ? 'sdk.stream' : 'sdk.http';
		const body = recordOf(error.error);
		const evidence = streamEvidence(source, body);
		const usage = responseUsage(body['usage']) ?? responseUsage(responseData(body)?.['usage']);
		return remoteError(error.status === undefined ? 'stream_error' : `http_${error.status}`, withTransport(
			error.headers ? transportEvidence(error.status ?? transport.httpStatus, error.headers) : transport,
			{ ...evidence, code: evidence.code ?? safeIdentifier(error.code), codeSource: evidence.codeSource ?? (error.code ? 'sdk.code' : undefined),
				type: evidence.type ?? safeIdentifier(error.type), typeSource: evidence.typeSource ?? (error.type ? 'sdk.type' : undefined) },
		), usage, reportedTier(responseData(body)?.['service_tier'] ?? body['service_tier']));
	}
	return reading ? remoteError('stream_incomplete', { ...transport, source: 'stream.interrupted' }) : remoteError('unknown', { source: 'local' });
}

const streamDisconnects = new Set(['UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'HPE_INVALID_EOF_STATE', 'UNDICI_EOF',
	'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
	'ENETDOWN', 'ENETRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE']);

type EndEvent = OpenAI.Responses.ResponseCompletedEvent | OpenAI.Responses.ResponseFailedEvent | OpenAI.Responses.ResponseIncompleteEvent;

/** 两处都是协议终态标记。任何一处明确失败，都不能按另一处的完成标记交付输出。 */
function streamEventType(sseType: string | undefined, dataType: string | undefined): string | undefined {
	for (const type of ['error', 'response.failed', 'response.incomplete']) {
		if (sseType === type || dataType === type) return type;
	}
	return dataType ?? sseType;
}

function responseData(data: Record<string, unknown>): Record<string, unknown> | undefined {
	const response = data['response'];
	return response !== null && typeof response === 'object' && !Array.isArray(response) ? recordOf(response) : undefined;
}

function isEndEvent(event: OpenAI.Responses.ResponseStreamEvent): event is EndEvent {
	return event.type === 'response.completed' || event.type === 'response.failed' || event.type === 'response.incomplete';
}

function checkResponse({ type, response }: EndEvent, data: Record<string, unknown>, transport: Omit<FailureEvidence, 'source'>): void {
	const usage = responseUsage(response?.usage);
	if (type === 'response.failed' || response?.status === 'failed' || response?.error || data['error']) {
		throw remoteError(data['error'] && response?.status === 'completed' ? 'stream_error' : 'response_failed',
			withTransport(transport, streamEvidence(type, data, recordOf(response))), usage);
	}
	if (type === 'response.incomplete' || response?.incomplete_details || (response?.status && response.status !== 'completed')) {
		const code = safeIdentifier(response?.incomplete_details?.reason);
		const evidence = streamEvidence('response.incomplete', data, recordOf(response));
		const source = 'response.incomplete_details.reason';
		const codes = evidence.reportedCodes ?? (evidence.code && evidence.codeSource ? [{ value: evidence.code, source: evidence.codeSource }] : []);
		throw remoteError('response_incomplete', withTransport(transport, code ? {
			...evidence, code, codeSource: source, reportedCodes: [...codes, { value: code, source }],
		} : evidence), usage);
	}
	if (!response) throw incompleteStream();
}

function responseUsage(value: unknown): IModelUsage | undefined {
	const usage = recordOf(value);
	const inputTokens = reportedTokens(usage['input_tokens']);
	const details = recordOf(usage['input_tokens_details']);
	const cachedTokens = reportedTokens(details['cached_tokens']);
	const outputTokens = reportedTokens(usage['output_tokens']);
	const reasoningTokens = reportedTokens(recordOf(usage['output_tokens_details'])['reasoning_tokens']);
	const writes = recordOf(details['cache_write_tokens_details']);
	const cache = cacheUsage(inputTokens, cachedTokens, details['cache_write_tokens'], writes['ttl_30m_tokens'], writes['ttl_12h_tokens']);
	if (inputTokens !== undefined || cachedTokens !== undefined || outputTokens !== undefined || reasoningTokens !== undefined || Object.keys(cache).length) {
		return { inputTokens, cachedTokens, outputTokens, ...(reasoningTokens !== undefined && { reasoningTokens }), ...cache };
	}
	return undefined;
}

function incompleteStream(): ModelError {
	return remoteError('stream_incomplete', { source: 'stream.interrupted' });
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
