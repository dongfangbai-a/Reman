/**
 * 估算输入 token：普通内容按 JSON 的 UTF-8 字节数 / 4；
 * 有加密内容的思考按加密内容字节数 / 8；图片按 32×32 的小块数，读不出尺寸时按固定值。
 * 只用来估算「上次请求之后新增的内容」和压缩后的整体长度，已知的部分用模型返回的实际用量。
 *
 * 二进制内容不按解码后的字节算：上下文里的图片一律是 resource: 引用，图片内容到发请求前才换成 data: 地址，
 * 而这里估算的是换之前的那一份（见 ContextBuilder.readUnits）；attachments 表里带着类型和大小，
 * 真要按二进制估就从那里取，不用在序列化后的文本里找 base64 的特征。
 */
const IMAGE_PATCH_SIZE = 32;
const IMAGE_UNKNOWN_TOKENS = 1944;

export function estimateTokens(items: readonly object[]): number {
	return items.reduce((sum, item) => sum + estimateItemTokens(item), 0);
}

/**
 * 一组输入的估算，分成「思考」和其余内容两份。上游对这两部分的计数可能差得多（有的不把思考摘要算进输入），
 * 校准时分开算：其余内容按估算计，思考按比值折算（见 Optimizer.measure）。
 */
export function estimateSplit(items: readonly object[]): { readonly other: number; readonly thinking: number } {
	let other = 0;
	let thinking = 0;
	for (const item of items) {
		const tokens = estimateItemTokens(item);
		if ((item as Record<string, unknown>)['type'] === 'reasoning') thinking += tokens;
		else other += tokens;
	}
	return { other, thinking };
}

/**
 * 一个单元的输入估算成的几份。other + thinking 是这个单元的估算（和 estimateTokens 一样）；
 * 其余几份是按部分分的：收到的内容、摘要和说明整个单元归一类，请求单元里工具调用和结果是 toolCalls，
 * 别的（思考、文字、别的模型补的说明）是 outputs，只有编号的那条用户消息不归任何一类
 * （用量的总数由各部分按比例分摊，编号消息算在 other 里）。
 */
export interface IUnitTokens {
	/** 不是思考的部分：编号消息、正文、工具调用和结果、输出的文字。 */
	readonly other: number;
	/** 思考项，包括别的模型补的明文思考说明。 */
	readonly thinking: number;
	readonly incoming: number;
	readonly summaries: number;
	readonly toolCalls: number;
	readonly outputs: number;
}

/** 一个单元的输入估算成几份（见 IUnitTokens）。numbered：请求单元最前面有只有编号的用户消息。 */
export function unitTokens(kind: 'incoming' | 'request' | 'summary' | 'omission', numbered: boolean, input: readonly object[]): IUnitTokens {
	const tokens = { other: 0, thinking: 0, incoming: 0, summaries: 0, toolCalls: 0, outputs: 0 };
	input.forEach((item, index) => {
		const value = estimateItemTokens(item);
		const type = (item as Record<string, unknown>)['type'];
		if (type === 'reasoning') tokens.thinking += value;
		else tokens.other += value;
		if (kind === 'incoming') tokens.incoming += value;
		else if (kind === 'summary' || kind === 'omission') tokens.summaries += value;
		else if (!(numbered && index === 0)) {
			if (type === 'function_call' || type === 'function_call_output') tokens.toolCalls += value;
			else tokens.outputs += value;
		}
	});
	return tokens;
}

export function estimateItemTokens(item: object): number {
	const record = item as Record<string, unknown>;
	if (record['type'] === 'reasoning') return estimateReasoningTokens(record);
	const urls = imageUrls(item);
	const serialized = JSON.stringify(item);
	let tokens = Math.floor(Buffer.byteLength(serialized, 'utf8') / 4);
	for (const url of urls) {
		// 图片在 JSON 里是一长串 base64，换成按尺寸估算的值。
		tokens += imageTokens(url) - Math.floor(Buffer.byteLength(url, 'utf8') / 4);
	}
	return Math.max(0, tokens);
}

function estimateReasoningTokens(item: Record<string, unknown>): number {
	const encrypted = item['encrypted_content'];
	if (typeof encrypted === 'string' && encrypted.length > 0) return Math.floor(Buffer.byteLength(encrypted, 'utf8') / 8);
	let bytes = 0;
	for (const key of ['summary', 'content']) {
		const parts = item[key];
		if (!Array.isArray(parts)) continue;
		for (const part of parts) {
			if (part && typeof part.text === 'string') bytes += Buffer.byteLength(part.text, 'utf8');
		}
	}
	return Math.floor(bytes / 4);
}

function imageUrls(value: unknown, urls: string[] = []): string[] {
	if (Array.isArray(value)) {
		for (const item of value) imageUrls(item, urls);
	} else if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>;
		if (record['type'] === 'input_image' && typeof record['image_url'] === 'string') urls.push(record['image_url']);
		for (const item of Object.values(record)) imageUrls(item, urls);
	}
	return urls;
}

function imageTokens(url: string): number {
	if (!url.startsWith('data:image/')) return IMAGE_UNKNOWN_TOKENS;
	const size = imageSize(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
	return size ? Math.ceil(size.width / IMAGE_PATCH_SIZE) * Math.ceil(size.height / IMAGE_PATCH_SIZE) : IMAGE_UNKNOWN_TOKENS;
}

/** 读 PNG、GIF、JPEG 的宽高；其他格式返回 undefined。 */
function imageSize(bytes: Buffer): { width: number; height: number } | undefined {
	try {
		if (bytes.toString('ascii', 1, 4) === 'PNG' && bytes.toString('ascii', 12, 16) === 'IHDR') {
			return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
		}
		if (bytes.toString('ascii', 0, 3) === 'GIF') return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
		if (bytes[0] === 0xff && bytes[1] === 0xd8) {
			let offset = 2;
			while (offset + 9 < bytes.length) {
				if (bytes[offset] !== 0xff) return undefined;
				const marker = bytes[offset + 1]!;
				if (marker >= 0xc0 && marker <= 0xc2) return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
				offset += 2 + bytes.readUInt16BE(offset + 2);
			}
		}
	} catch {
		// 数据不完整，按读不出尺寸处理。
	}
	return undefined;
}
