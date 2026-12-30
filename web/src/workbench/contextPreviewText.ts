/** 正文为空时用第一条非空摘要，不在折叠标题显示密文。 */
export function thinkingLabel(record: Record<string, unknown>): string {
	const { content, summary } = record;
	const body = typeof content === 'string' || Array.isArray(content) ? textOf({ content }) : '';
	if (body) return `思考：${body}`;
	for (const part of Array.isArray(summary) ? summary : [summary]) {
		// 折叠标题是纯文本，去掉包住整条摘要标题的加粗标记。
		const text = oneLine(partText(part)?.trimStart() ?? '').replace(/^\*\*([^*]+)\*\*$/, '$1').trim();
		if (text) return `思考：${text}`;
	}
	return '思考：无可预览文本';
}

function asRecord(part: unknown): Record<string, unknown> | undefined {
	return part && typeof part === 'object' ? part as Record<string, unknown> : undefined;
}

function partText(part: unknown): string | undefined {
	if (typeof part === 'string') return part;
	const text = asRecord(part)?.['text'];
	return typeof text === 'string' ? text : undefined;
}

export function textOf(record: Record<string, unknown>): string {
	return oneLine(rawTextOf(record));
}

/**
 * 一张图片在摘要里写什么。预览时图片内容已经换成占位（见 Resources.describe），image_url 里就是「[Image | image/png | 12.3 KB]」
 * 这样一段文字，直接用；外链（以及理论上才有的 data: 地址）只写「[图片]」，不把 base64 带到页面上。
 * 占位的格式由 resources.test.ts 钉住：新占位以「[Image |」开头，旧占位以「[图片」开头。
 */
function imageText(part: Record<string, unknown>): string {
	const url = part['image_url'];
	return typeof url === 'string' && (url.startsWith('[Image |') || url.startsWith('[图片')) ? url : '[图片]';
}

function rawTextOf(record: Record<string, unknown>, max = 1200): string {
	const content = record['content'] ?? record['summary'];
	if (typeof content === 'string') return content.slice(0, max);
	if (content === null || content === undefined) return '';
	if (!Array.isArray(content)) return (JSON.stringify(content) ?? '').slice(0, max);
	const parts: string[] = [];
	let used = 0;
	for (const part of content) {
		const record = asRecord(part);
		const text = partText(part) ?? (record?.['type'] === 'input_image' ? imageText(record) : '');
		if (!text) continue;
		const room = max - used;
		if (room <= 0) break;
		parts.push(text.length > room ? text.slice(0, room) : text);
		used += Math.min(text.length, room);
	}
	return parts.join('\n');
}

/** 单行摘要；只处理开头一段，避免对整段长文本做正则，超过 300 字由 CSS 决定省略。 */
function oneLine(text: string, max = 300): string {
	const head = text.length > max * 4 ? text.slice(0, max * 4) : text;
	const flat = head.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
