import { errorMessage, invalid } from '../common/errors.ts';
import { isRecord } from '../common/json.ts';
import { modelsEndpoint } from './endpoint.ts';
import type { IUsableProvider } from './config.ts';

const TIMEOUT_MS = 15_000;

/** 上游声明的能力，仅用于配置提示。最大输出量不是用户设置的请求上限。 */
export interface IUpstreamModel {
	readonly model: string;
	readonly contextWindow: number | undefined;
	readonly vision: boolean | undefined;
	readonly inputModalities?: readonly string[];
	readonly maxOutputTokens?: number;
	readonly reasoningLevels?: readonly string[];
	/** 是否已经添加到这个供应商。 */
	readonly added: boolean;
}

/** 请求供应商的模型列表（`GET …/models`），列出它提供的模型。 */
export async function fetchUpstreamModels(provider: IUsableProvider): Promise<IUpstreamModel[]> {
	const url = modelsEndpoint(provider.baseUrl, provider.endpointMode);
	let response: Response;
	try {
		response = await fetch(url, { headers: { Authorization: `Bearer ${provider.apiKey}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
	} catch (error) {
		throw invalid(`请求 ${url} 失败：${errorMessage(error)}`);
	}
	if (!response.ok) throw invalid(`请求 ${url} 失败（HTTP ${response.status}）：${(await response.text()).slice(0, 300)}`);
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw invalid(`${url} 返回的不是 JSON`);
	}
	const data = (body as { data?: unknown } | null)?.data;
	if (!Array.isArray(data)) throw invalid(`${url} 返回的内容中没有模型列表（data）`);
	const added = new Set(provider.models.map(model => model.model));
	const models = new Map<string, IUpstreamModel>();
	for (const item of data) {
		if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || models.has(item.id)) continue;
		const input = inputModalities(item);
		const maxOutputTokens = item.max_output_tokens;
		const levels = labels(item.supported_reasoning_levels, value => isRecord(value) ? value.effort : value);
		models.set(item.id, {
			model: item.id, contextWindow: contextWindow(item), added: added.has(item.id), vision: input?.includes('image'),
			...(input && { inputModalities: input }),
			...(typeof maxOutputTokens === 'number' && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 && { maxOutputTokens }),
			...(levels && { reasoningLevels: levels }),
		});
	}
	return [...models.values()].sort((left, right) => left.model.localeCompare(right.model));
}

/** OpenRouter 写在 context_length，vLLM 写在 max_model_len，其他常见写法也认。 */
function contextWindow(record: Record<string, unknown>): number | undefined {
	for (const key of ['context_length', 'context_window', 'max_model_len', 'max_context_length']) {
		const value = record[key];
		if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
	}
	return undefined;
}

/** 只传递简短的能力标识，不把上游的整个对象交给前端。 */
function labels(list: unknown, read: (value: unknown) => unknown = value => value): string[] | undefined {
	if (!Array.isArray(list)) return undefined;
	const names = new Set<string>();
	for (const item of list) {
		const name = read(item);
		if (typeof name === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(name.trim())) names.add(name.trim().toLowerCase());
	}
	return names.size ? [...names] : undefined;
}

/** 仅看输入，不能从图片输出能力推断可看图。缺失、空列表或无效值保留为未知。 */
function inputModalities({ modalities, architecture, input_modalities }: Record<string, unknown>) {
	return labels(isRecord(modalities) ? modalities.input : undefined)
		?? labels(isRecord(architecture) ? architecture.input_modalities : undefined)
		?? labels(input_modalities);
}
