import { createHash } from 'node:crypto';
import type { IModelRequest, IModelResponse, ModelError } from '../models/client.ts';
import { safeIdentifier } from '../models/failures.ts';

/** 只在同一成员、同一连接和模型之间比较。配置改动后绝不把上一供应商的响应 ID 发给新地址。 */
function scope(provider: string, request: IModelRequest): string {
	return createHash('sha256').update(JSON.stringify([provider, request.model, request.connection])).digest('hex');
}

function supportsComparison(request: IModelRequest, response: IModelResponse): boolean {
	// 支持命名空间前缀（如 codex/）。其他模型只在回包出现新版缓存字段时尝试。
	const match = /(?:^|\/)gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(request.model);
	return !!response.supportsCacheComparison || !!match && (Number(match[1]) > 5 || Number(match[1]) === 5 && Number(match[2]) >= 6);
}

/** 诊断是短期参照。普通回复成功但没有可用 ID 时丢弃旧值，不能跨成员或重启复用。 */
export class CacheComparisons {
	private readonly last = new Map<string, { scope: string; id: string; requestId?: number }>();
	private readonly rejected = new Set<string>();

	forget(memberId: string): void {
		this.last.delete(memberId);
	}

	remember(memberId: string, provider: string, request: IModelRequest, response: IModelResponse, requestId?: number): void {
		const id = safeIdentifier(response.responseId);
		if (id && (!request.connection.apiKey || !id.includes(request.connection.apiKey)) && supportsComparison(request, response)) {
			this.last.set(memberId, { scope: scope(provider, request), id, requestId });
		} else this.forget(memberId);
	}

	unsupported(provider: string, request: IModelRequest): boolean {
		return this.rejected.size > 0 && this.rejected.has(scope(provider, request));
	}

	comparison(memberId: string, provider: string, request: IModelRequest): string | undefined {
		const last = this.last.get(memberId);
		return last && last.scope === scope(provider, request) && !this.rejected.has(last.scope) ? last.id : undefined;
	}

	/** 调试文件只关联本地请求号；比较目标未录制时，不能误配更早的对话。 */
	localRequestId(memberId: string, comparisonId: string): number | undefined {
		const last = this.last.get(memberId);
		return last?.id === comparisonId ? last.requestId : undefined;
	}

	/** 只在 HTTP 明确拒绝可选字段时去掉它。流式失败、超时、取消和禁止重试均不触发降级。 */
	rejectedParameter(provider: string, request: IModelRequest, error: ModelError): boolean {
		const { source, httpStatus, parameter, retryAllowed } = error.evidence;
		if (!request.comparisonResponseId || source !== 'sdk.http' || (httpStatus !== 400 && httpStatus !== 422)
			|| error.category !== 'client_error' || retryAllowed === false || error.usage
			|| !['prompt_cache_options', 'prompt_cache_options.comparison_response_id', 'comparison_response_id'].includes(parameter ?? '')) return false;
		this.rejected.add(scope(provider, request));
		return true;
	}
}
