export type FailureSource = 'sdk.abort' | 'sdk.http' | 'sdk.stream' | 'sdk.timeout' | 'sdk.connection' | 'stream.interrupted' | 'response.failed' | 'response.completed' | 'response.incomplete' | 'event.error' | 'local';
export type FailureCategory = 'stopped' | 'input_limit' | 'quota' | 'rate_limit' | 'unknown_rate_limit' | 'http_timeout' | 'conflict' | 'client_error' | 'server_error' | 'timeout' | 'network' | 'stream_interrupted' | 'stream_failure' | 'incomplete' | 'unknown';

interface ReportedIdentifier { readonly value: string; readonly source: string }
interface ReportedRetry { readonly allowed: boolean; readonly source: string }

// 仅用于诊断，不作为上游错误码或重试依据。缺失表示当前传输未提供该信号。
export const TRANSPORT_FLAGS = ['connectionEstablished', 'connectionReused', 'requestBodySent', 'responseHeadersReceived',
	'firstEventReceived', 'outputStarted', 'completedReceived', 'recoveredAfterCompleted'] as const;
export type TransportDiagnostics = Partial<Record<typeof TRANSPORT_FLAGS[number], boolean>> & {
	firstResponseMs?: number;
	transportErrorCode?: string;
};

const transportCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE',
	'ENETDOWN', 'ENETRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_TLS_CERT_ALTNAME_INVALID',
	'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
	'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
	'HPE_INVALID_EOF_STATE', 'UNDICI_EOF']);

export function transportCode(value: unknown): string | undefined {
	return typeof value === 'string' && transportCodes.has(value) ? value : undefined;
}

/** 存入诊断、从旧库读取时都只接受已知布尔量、计时和错误枚举。 */
export function safeTransport(value: unknown): TransportDiagnostics | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const raw = value as Record<string, unknown>;
	const result: TransportDiagnostics = {};
	for (const flag of TRANSPORT_FLAGS) if (typeof raw[flag] === 'boolean') result[flag] = raw[flag];
	const ms = raw.firstResponseMs;
	if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0) result.firstResponseMs = ms;
	const code = transportCode(raw.transportErrorCode);
	if (code) result.transportErrorCode = code;
	return Object.keys(result).length ? result : undefined;
}

export interface FailureEvidence {
	readonly source: FailureSource;
	readonly transport?: TransportDiagnostics;
	readonly httpStatus?: number;
	readonly upstreamStatus?: number;
	readonly code?: string;
	readonly codeSource?: string;
	readonly type?: string;
	readonly typeSource?: string;
	readonly parameter?: string;
	readonly requestId?: string;
	readonly responseId?: string;
	readonly upstreamStatusSource?: string;
	readonly retrySource?: string;
	readonly conflictingRetry?: boolean;
	readonly reportedStatuses?: readonly { readonly status: number; readonly source: string }[];
	readonly reportedCodes?: readonly ReportedIdentifier[];
	readonly reportedTypes?: readonly ReportedIdentifier[];
	readonly reportedRetries?: readonly ReportedRetry[];
	readonly retryAllowed?: boolean;
	readonly retryAfter?: string;
}

const INPUT_LIMIT = ['context_length_exceeded', 'context_window_exceeded', 'input_length_exceeded', 'input_too_long', 'prompt_too_long'];
const QUOTA = ['insufficient_quota', 'insufficient_balance', 'billing_hard_limit_reached'];
const DETERMINISTIC = ['invalid_api_key', 'authentication_error', 'permission_denied',
	'invalid_request_error', 'invalid_prompt', 'data_residency_mismatch', 'bio_policy', 'misalignment_policy_violation',
	'invalid_image', 'invalid_image_format', 'invalid_base64_image', 'invalid_image_url', 'image_too_large', 'image_too_small',
	'image_parse_error', 'image_content_policy_violation', 'invalid_image_mode', 'image_file_too_large', 'unsupported_image_media_type',
	'empty_image_file', 'image_file_not_found', 'unsupported_response_format', 'invalid_json_schema'];
const RATE_LIMIT = ['rate_limit_exceeded'];
const BACKOFF = [4000, 8000, 16000, 32000];
export const MAX_AUTOMATIC_RETRIES = BACKOFF.length;

export function classifyFailure(evidence: FailureEvidence): { category: FailureCategory; basis: string; maxRetries: number } {
	const { source, httpStatus, upstreamStatus, code, type, codeSource, typeSource, retryAllowed } = evidence;
	if (source === 'sdk.abort') return { category: 'stopped', basis: source, maxRetries: 0 };
	const status = httpStatus !== undefined && httpStatus >= 400 ? httpStatus : upstreamStatus;
	const basis = status === upstreamStatus && !(httpStatus !== undefined && httpStatus >= 400)
		? evidence.upstreamStatusSource ?? `${source}.upstream_status` : `${source}.http_status`;
	const identifiers = [
		...evidence.reportedCodes ?? (code ? [{ value: code, source: codeSource ?? 'code' }] : []),
		...evidence.reportedTypes ?? (type ? [{ value: type, source: typeSource ?? 'type' }] : []),
	];
	for (const [values, category] of [[INPUT_LIMIT, 'input_limit'], [QUOTA, 'quota'], [DETERMINISTIC, 'client_error']] as const) {
		const match = identifiers.find(({ value }) => values.includes(value));
		if (match) return { category, basis: match.source, maxRetries: 0 };
	}
	if (source === 'response.incomplete') {
		const match = identifiers.find(({ value }) => value === 'content_filter' || value === 'max_output_tokens');
		if (match) return { category: 'incomplete', basis: match.source, maxRetries: 0 };
	}
	if (status !== undefined && status >= 400 && status < 500 && ![408, 409, 429].includes(status)) return { category: 'client_error', basis, maxRetries: 0 };
	if (status === 408) return { category: 'http_timeout', basis, maxRetries: 1 };
	if (status === 409) return { category: 'conflict', basis, maxRetries: retryAllowed === true ? 1 : 0 };
	const rateLimit = identifiers.find(({ value }) => RATE_LIMIT.includes(value));
	if (rateLimit) return { category: 'rate_limit', basis: rateLimit.source, maxRetries: 2 };
	if (status === 429) return { category: 'unknown_rate_limit', basis, maxRetries: 1 };
	const serverError = identifiers.find(({ value }) => value === 'server_error');
	if (source.startsWith('response.') && serverError) return { category: 'server_error', basis: serverError.source, maxRetries: 4 };
	if (status !== undefined && status >= 500 && status < 600) return { category: 'server_error', basis, maxRetries: 4 };
	switch (source) {
		case 'sdk.timeout': return { category: 'timeout', basis: source, maxRetries: 4 };
		case 'sdk.connection': return { category: 'network', basis: source, maxRetries: 4 };
		case 'stream.interrupted': return { category: 'stream_interrupted', basis: source, maxRetries: 4 };
		case 'sdk.stream':
		case 'response.failed':
		case 'response.completed':
		case 'event.error': return { category: 'stream_failure', basis: source, maxRetries: 4 };
		case 'response.incomplete': return { category: 'incomplete', basis: source, maxRetries: 0 };
		default: return { category: 'unknown', basis: source, maxRetries: 0 };
	}
}

export type RetryReason = 'retry' | 'stopped' | 'forbidden' | 'input_limit' | 'quota' | 'not_retryable' | 'exhausted' | 'wait_too_long' | 'runtime_interrupted' | 'preparation_failed';
export interface RetryDecision {
	readonly reason: RetryReason;
	readonly maxRetries: number;
	readonly retryAfterAt?: number;
	readonly retryAfterMs?: number;
	readonly nextAt?: number;
	readonly waitMs?: number;
}

export function decideRetry(evidence: FailureEvidence, attempt: number, stopped: boolean, now: number, random: () => number): RetryDecision {
	const { category, maxRetries } = classifyFailure(evidence);
	const retryAfter = parseRetryAfter(evidence.retryAfter, now);
	const decision = { maxRetries, ...retryAfter };
	if (stopped || category === 'stopped') return { ...decision, reason: 'stopped' };
	if (evidence.retryAllowed === false) return { ...decision, reason: 'forbidden' };
	if (category === 'input_limit' || category === 'quota') return { ...decision, reason: category };
	if (!maxRetries) return { ...decision, reason: 'not_retryable' };
	if (attempt > maxRetries || attempt > BACKOFF.length) return { ...decision, reason: 'exhausted' };
	if ((retryAfter?.retryAfterMs ?? 0) > 60_000) return { ...decision, reason: 'wait_too_long' };
	const base = category === 'unknown_rate_limit' ? 8000 : BACKOFF[attempt - 1]!;
	const minimum = Math.max(base, retryAfter?.retryAfterMs ?? 0);
	const waitMs = minimum + Math.floor(random() * Math.min(base / 10, 60_000 - minimum));
	return { ...decision, reason: 'retry', waitMs, nextAt: now + waitMs };
}

function parseRetryAfter(value: string | undefined, now: number): { retryAfterMs: number; retryAfterAt?: number } | undefined {
	const header = value?.trim();
	if (!header) return undefined;
	if (/^\d+$/.test(header)) {
		const milliseconds = Number(header) * 1000;
		return Number.isSafeInteger(now + milliseconds) && now + milliseconds <= 8.64e15
			? { retryAfterMs: milliseconds, retryAfterAt: now + milliseconds }
			: { retryAfterMs: Number.MAX_SAFE_INTEGER };
	}
	const at = parseHttpDate(header, now);
	return at !== undefined && at > now ? { retryAfterAt: at, retryAfterMs: at - now } : undefined;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseHttpDate(header: string, now: number): number | undefined {
	const standard = /^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(header);
	const obsolete = /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(header);
	const asctime = /^(\w{3}) (\w{3}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(header);
	const fields = standard ?? obsolete ?? (asctime && [asctime[0], asctime[1], asctime[3], asctime[2], asctime[5], asctime[4]]);
	if (!fields) return undefined;
	const [, weekday, day, month, year, time] = fields as [string, string, string, string, string, string];
	const monthIndex = MONTHS.indexOf(month);
	if (monthIndex < 0) return undefined;
	let fullYear = Number(year);
	if (obsolete) {
		const current = new Date(now).getUTCFullYear();
		fullYear += Math.floor(current / 100) * 100;
		if (fullYear < current - 50) fullYear += 100;
		if (fullYear > current + 50) fullYear -= 100;
	}
	const [hours, minutes, seconds] = time.split(':').map(Number) as [number, number, number];
	const date = new Date(0);
	date.setUTCFullYear(fullYear, monthIndex, Number(day));
	date.setUTCHours(hours, minutes, seconds, 0);
	if (date.getUTCMonth() !== monthIndex || date.getUTCDate() !== Number(day)
		|| hours > 23 || minutes > 59 || seconds > 59 || (obsolete ? LONG_WEEKDAYS : WEEKDAYS)[date.getUTCDay()] !== weekday) return undefined;
	return date.getTime();
}

const LABELS: Record<FailureCategory, string> = {
	stopped: '模型请求已停止', input_limit: '上游提示输入超限', quota: '上游报告额度或余额不足', rate_limit: '短期限流',
	unknown_rate_limit: '请求受限，具体原因未知', http_timeout: '上游请求超时', conflict: '上游报告请求冲突',
	client_error: '上游拒绝请求', server_error: '模型服务暂时不可用', timeout: '连接模型服务超时', network: '连接模型服务失败',
	stream_interrupted: '模型输出中途断开', stream_failure: '模型响应失败，缺少明确的结构化分类依据', incomplete: '模型响应不完整', unknown: '调用模型出错',
};

/** 适合单独展示的失败分类，排除无具体原因的失败和主动停止。 */
export const FAILURE_LABELS = {
	input_limit: '输入超限', quota: '额度不足', rate_limit: '限流', unknown_rate_limit: '请求受限',
	http_timeout: '请求超时', conflict: '请求冲突', client_error: '请求被拒', server_error: '服务不可用',
	timeout: '连接超时', network: '连接失败', stream_interrupted: '流式中断', stream_failure: '响应失败', incomplete: '响应不完整',
} satisfies Record<Exclude<FailureCategory, 'unknown' | 'stopped'>, string>;

export function failureLabel(category: FailureCategory): string {
	return LABELS[category];
}

export function readFailureCategory(value: unknown): FailureCategory | undefined {
	return typeof value === 'string' && Object.hasOwn(LABELS, value) ? value as FailureCategory : undefined;
}

export function safeIdentifier(value: unknown): string | undefined {
	if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
	if (typeof value !== 'string' || !/^[\w.-]{1,96}$/.test(value) || /^(?:sk[-_]|Bearer|eyJ)/i.test(value)) return undefined;
	return value;
}

export function safeHttpStatus(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** 上游说明可能回显请求内容。持久化和展示仅使用结构化摘要。 */
export function failureSummary(evidence: FailureEvidence, category = classifyFailure(evidence).category): string {
	const status = evidence.httpStatus !== undefined && evidence.httpStatus >= 400 ? evidence.httpStatus : evidence.upstreamStatus;
	return `${failureLabel(category)}${status ? `（HTTP ${status}）` : ''}`;
}

/** 网关可能把本次凭据塞进看似合法的标识。先分类，再过滤持久化字段。 */
export function diagnosticEvidence(evidence: FailureEvidence, apiKey: string): Omit<FailureEvidence, 'retryAfter'> {
	const { retryAfter: _, ...safe } = evidence;
	const filtered = (value: string | undefined) => value && (!apiKey || !value.includes(apiKey)) ? value : undefined;
	return { ...safe, transport: safeTransport(safe.transport),
		code: filtered(safe.code), type: filtered(safe.type), parameter: filtered(safe.parameter),
		requestId: filtered(safe.requestId), responseId: filtered(safe.responseId),
		reportedCodes: safe.reportedCodes?.filter(({ value }) => filtered(value)),
		reportedTypes: safe.reportedTypes?.filter(({ value }) => filtered(value)),
	};
}
