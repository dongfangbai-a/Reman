/** 只解析文件头。相同的内联图和资源引用应使用同一组尺寸，不依据文件名猜格式。 */
export interface IImageSize { readonly width: number; readonly height: number }
export const IMAGE_HEAD_LIMIT = 96 * 1024;
/** 只附在估算副本上，不可由普通 JSON 字段伪造，也不进入请求或 UI。 */
export const estimateSize = Symbol('estimateSize');

export function imageSize(bytes: Buffer): IImageSize | undefined {
	if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a
		&& bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
		return dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
	}
	if (bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) {
		return dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
	}
	if (bytes.length >= 25 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
		const kind = bytes.toString('ascii', 12, 16);
		if (kind === 'VP8L' && bytes[20] === 0x2f) {
			const packed = bytes.readUInt32LE(21);
			return dimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
		}
		if (bytes.length < 30) return;
		if (kind === 'VP8X') return dimensions(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
		if (kind === 'VP8 ' && bytes.readUIntBE(23, 3) === 0x9d012a) return dimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
	}
	if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
	// JPEG 的 SOF 可能在 EXIF 之后；不越过探测上限去找它。
	let offset = 2;
	while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
		const marker = bytes[offset + 1]!;
		if (marker === 0xff) { offset++; continue; }
		const length = bytes.readUInt16BE(offset + 2);
		if (length < 2 || marker === 0xda || marker === 0xd9) return;
		if (marker >= 0xc0 && marker <= 0xc2) {
			if (length < 8 || offset + 9 > bytes.length) return;
			return dimensions(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
		}
		offset += 2 + length;
	}
}

function dimensions(width: number, height: number): IImageSize | undefined {
	if (width > 0 && height > 0 && width <= 0x7fffffff && height <= 0x7fffffff) return { width, height };
}
