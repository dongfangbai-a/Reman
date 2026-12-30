/** Responses API 把拒绝原因放在 refusal 段。只提取供显示、检索的文字，回放保留原始结构。 */
export function messageText(content: unknown): string {
	if (!Array.isArray(content)) return '';
	return content.map(part => {
		if (part?.type === 'refusal' && typeof part.refusal === 'string') return part.refusal;
		return typeof part?.text === 'string' ? part.text : '';
	}).join('');
}

export function hasRefusal(content: unknown): boolean {
	return Array.isArray(content) && content.some(part => part?.type === 'refusal');
}
