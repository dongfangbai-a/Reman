import { createHash } from 'node:crypto';
import { isRecord } from '../common/json.ts';

export interface IBlockDigest {
	readonly bytes: number;
	readonly sha256: string;
}
export interface IRequestManifest {
	readonly body: IBlockDigest;
	readonly fields: Record<string, IBlockDigest>;
	readonly input: readonly IBlockDigest[];
	readonly tools: readonly IBlockDigest[];
}

/** 整包取实际 UTF-8 字节；块取解析后按原顺序紧凑序列化的 JSON，摘要始终在脱敏前计算。 */
function digest(text: string): IBlockDigest {
	return { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
}

function block(value: unknown): IBlockDigest { return digest(JSON.stringify(value)); }

function pretty(value: unknown): string { return JSON.stringify(value, null, '  ') + '\n'; }

// 不记录 HTTP 头。正文里对已知凭据再做一次防御性替换；任意自由文本仍可能含有其他秘密。
const OPAQUE = /^(?:prompt_cache_key|comparison_response_id|previous_response_id|response_id|encrypted_content|image_url|file_data|authorization|proxy-authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|password|secret)$/i;

export function redactText(text: string, secrets: readonly string[]): string {
	for (const secret of secrets) {
		if (secret && text.includes(secret)) text = text.replaceAll(secret, '[redacted]');
	}
	return text.replace(/\bBearer\s+[^\s"'`,;]+/gi, 'Bearer [redacted]')
		.replace(/\bsk-[a-z0-9_-]{16,}/gi, '[redacted]');
}

/** 另存按行展开的内容，类似逐块打印，JSON 本身保留类型、层级、换行和数组顺序。 */
function readable(value: unknown, secrets: readonly string[], lines: string[], path = '$', key = ''): unknown {
	if (value === null) return null;
	if (typeof value === 'string') {
		if (OPAQUE.test(key) || /^data:[^,]*;base64,/i.test(value)) return { omitted: true, ...digest(value) };
		const safe = redactText(value, secrets);
		if (safe.includes('\n') || ['text', 'arguments', 'output', 'description', 'instructions', 'content'].includes(key)) {
			lines.push(`--- ${path} ---`, safe, '');
		}
		return safe;
	}
	if (Array.isArray(value)) return value.map((item, i) => readable(item, secrets, lines, `${path}[${i}]`));
	if (!isRecord(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => {
		const safe = redactText(name, secrets);
		return [safe, readable(item, secrets, lines, `${path}.${safe}`, name)];
	}));
}

/** 输入仅来自 SDK fetch 的请求体。摘要不保存正文、工具名、函数参数、缓存键或 ID。 */
export function requestFiles(body: string, full: boolean, secrets: readonly string[]): Record<string, string> {
	const request: unknown = JSON.parse(body);
	if (!isRecord(request) || !Array.isArray(request.input)) throw new Error('unexpected request shape');
	const manifest: IRequestManifest = {
		body: digest(body),
		fields: Object.fromEntries(Object.entries(request).map(([name, value]) => [name, block(value)])),
		input: request.input.map(block), tools: Array.isArray(request.tools) ? request.tools.map(block) : [],
	};
	const files: Record<string, string> = { 'manifest.json': pretty(manifest) };
	if (full) {
		const lines: string[] = [];
		files['request.json'] = pretty(readable(request, secrets, lines));
		files['blocks.txt'] = lines.join('\n');
	}
	return files;
}
