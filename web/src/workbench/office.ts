/** 工作台只预览三种现代 Office 文件。附件和本机链接用同一套判断，不根据文件名猜格式。 */
export type OfficeFormat = 'docx' | 'xlsx' | 'pptx';

export function officeFormat(mime: string | undefined): OfficeFormat | undefined {
	switch (mime) {
		case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return 'docx';
		case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return 'xlsx';
		case 'application/vnd.openxmlformats-officedocument.presentationml.presentation': return 'pptx';
	}
}

const MiB = 1024 * 1024;
// 压缩后的工作簿可能展开成大量单元格，给它比主要包含图片的演示文稿更小的预算。
const MAX_MIB = { docx: 20, xlsx: 10, pptx: 50 };
const WORKSHEET_LIMITS = { maxRows: 50_000, maxCells: 150_000, maxOwnedUtf8Bytes: 16 * MiB, maxJsonBytes: 32 * MiB };

export function officeSizeError(format: OfficeFormat, size: number | undefined): string | undefined {
	if (size === undefined || !Number.isSafeInteger(size) || size < 0) return '无法确认文件大小';
	if (size === 0) return '文件为空';
	if (size > MAX_MIB[format] * MiB) return `文件过大，.${format} 预览上限为 ${MAX_MIB[format]} MiB`;
}

// 原文件大小只是第一道限制。还要限制 ZIP 展开、单个工作表的模型和图片解码，均不放宽引擎的默认上限。
export function officeLoadOptions(format: OfficeFormat, signal: AbortSignal) {
	return {
		signal,
		mode: 'worker' as const,
		cjkFallback: 'sc' as const,
		workerTimeoutMs: 20_000,
		resourceLimits: {
			maxArchiveEntryBytes: 32 * MiB,
			maxTotalInflatedBytes: (format === 'pptx' ? 96 : 64) * MiB,
			maxArchiveEntries: 2048,
		},
		...(format === 'xlsx' ? { xlsxWorksheetLimits: WORKSHEET_LIMITS } : {}),
	};
}

export const officeImages = { decodedByteBudget: 48 * MiB, resolution: 'display' } as const;

/** 只把我们自己的提示传给界面，解析器的异常可能包含文档内容。 */
class PreviewError extends Error {}

export function officeError(error: unknown): string {
	if (error instanceof PreviewError) return error.message;
	const problem = error as { code?: unknown; details?: { violation?: { metric?: unknown } } } | null;
	switch (problem?.code) {
		case 'ooxml-resource-limit': {
			const metric = problem.details?.violation?.metric;
			if (metric === 'rows') return `工作表过大，每张表最多预览 ${WORKSHEET_LIMITS.maxRows.toLocaleString('zh-CN')} 行`;
			if (metric === 'cells') return `工作表过大，每张表最多预览 ${WORKSHEET_LIMITS.maxCells.toLocaleString('zh-CN')} 个单元格`;
			return '文件展开后过大或内容过于复杂，已停止预览';
		}
		case 'ooxml-decoded-image-limit': return '文档中的图片超出解码上限，已停止预览';
		case 'encrypted':
		case 'unsupported-encryption': return '暂不支持预览加密文件';
		case 'not-ooxml':
		case 'legacy-binary-format': return '文件已损坏或不是受支持的 Office 格式';
		default: return '文件读取或渲染失败，可刷新重试';
	}
}

/**
 * 信息和内容两次请求之间文件可能已被替换。Range 让运行时最多发送刚检查过的字节数；
 * 再核对总长并按块填入一个定长缓冲区，即使代理忽略 Range 或没有 Content-Length 也不无限读取。
 */
export async function readOfficeFile(url: string, format: OfficeFormat, size: number, signal: AbortSignal): Promise<ArrayBuffer> {
	const invalid = officeSizeError(format, size);
	if (invalid) throw new PreviewError(invalid);
	signal.throwIfAborted();
	const response = await fetch(url, { headers: { Range: `bytes=0-${size - 1}` }, cache: 'no-store', signal });
	const reader = response.body?.getReader();
	if (!reader) throw new PreviewError('未读取到文件内容，请刷新重试');
	const changed = new PreviewError('文件大小已变化，请刷新后重试');
	try {
		if (response.status !== 200 && response.status !== 206) throw new PreviewError('文件读取失败，请刷新重试');
		if (response.status === 206 && response.headers.get('Content-Range') !== `bytes 0-${size - 1}/${size}`) throw changed;
		const length = response.headers.get('Content-Length');
		if (length !== null && Number(length) !== size) throw changed;
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (offset + value.length > size) throw changed;
			bytes.set(value, offset);
			offset += value.length;
		}
		if (offset !== size) throw changed;
		return bytes.buffer;
	} finally {
		void reader.cancel().catch(() => undefined);
	}
}
