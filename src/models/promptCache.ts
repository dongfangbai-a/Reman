/** 缓存写入及其保留时长分布都属于输入。没有报告的字段保持缺失，不能按零算。 */
export interface ICacheUsage {
	readonly cacheWriteTokens?: number;
	readonly cacheWrite30mTokens?: number;
	readonly cacheWrite12hTokens?: number;
	readonly plainInputTokens?: number;
}

export const CACHE_MISS_REASONS = {
	model_changed: '本次使用的模型与上次不同',
	prompt_cache_key_changed: '缓存键发生变化',
	tools_changed: '可用工具或工具定义发生变化',
	text_format_changed: '本次整理与上次对话要求的输出格式不同',
	reasoning_effort_changed: '本次使用的思考强度与上次不同',
	verbosity_changed: '回答的详细程度要求发生变化',
	context_compacted: '上下文已经过压缩',
	input_changed: '输入的上下文内容发生变化',
	service_tier_changed: '供应商的服务层级发生变化',
} as const;

export interface ICacheDiagnostic {
	readonly type: 'cache_hit' | 'cache_miss' | 'comparison_response_not_found' | 'unavailable' | 'not_reported' | 'unsupported';
	readonly reason?: keyof typeof CACHE_MISS_REASONS;
	readonly missedTokens?: number;
	readonly reusableTokens?: number;
}

export function reportedTokens(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** 普通输入只能逐条推导，避免把未报告写入量的旧请求混入差值。 */
export function cacheUsage(input: number | null | undefined, read: number | null | undefined, write: unknown, short: unknown, long: unknown): ICacheUsage {
	const cacheWriteTokens = reportedTokens(write);
	const cacheWrite30mTokens = reportedTokens(short);
	const cacheWrite12hTokens = reportedTokens(long);
	const plain = input != null && read != null && cacheWriteTokens !== undefined ? input - read - cacheWriteTokens : undefined;
	return {
		...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
		...(cacheWrite30mTokens !== undefined && { cacheWrite30mTokens }),
		...(cacheWrite12hTokens !== undefined && { cacheWrite12hTokens }),
		...(plain !== undefined && plain >= 0 && { plainInputTokens: plain }),
	};
}

/** 只接受枚举和计数，不透传供应商正文、响应 ID 或其他扩展字段。 */
export function cacheDiagnostic(value: unknown): ICacheDiagnostic | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const { type, reason, cache_missed_tokens, comparison_reusable_tokens } = value as Record<string, unknown>;
	if (type === 'cache_hit' || type === 'comparison_response_not_found' || type === 'unavailable') return { type };
	if (type !== 'cache_miss') return undefined;
	const missedTokens = reportedTokens(cache_missed_tokens);
	const reusableTokens = reportedTokens(comparison_reusable_tokens);
	return {
		type,
		...(typeof reason === 'string' && Object.hasOwn(CACHE_MISS_REASONS, reason) && { reason: reason as keyof typeof CACHE_MISS_REASONS }),
		...(missedTokens !== undefined && { missedTokens }),
		...(reusableTokens !== undefined && { reusableTokens }),
	};
}
