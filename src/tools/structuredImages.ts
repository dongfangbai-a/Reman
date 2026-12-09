import { invalid } from '../common/errors.ts';
import type { IToolImage } from '../resources/resources.ts';

/** 工具在 structuredContent 中声明图片时写的位置。 */
export interface IStructuredImage {
	readonly imageIndex: number;
	readonly source: string;
}

/**
 * 把 structuredContent 中的 { imageIndex, source } 一对一替换成资源引用。
 * 每个图片块都必须被引用且只引用一次，避免把文字和不对应的页面图交给脚本。
 */
export function linkStructuredImages(value: unknown, images: readonly IToolImage[]): unknown {
	if (!hasImageDescription(value)) return value;
	const linked = new Set<IToolImage>();
	const visit = (current: unknown): unknown => {
		if (Array.isArray(current)) return current.map(visit);
		if (typeof current !== 'object' || current === null) return current;
		const record = current as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.includes('imageIndex')) {
			const index = record['imageIndex'];
			const source = record['source'];
			if (typeof index !== 'number' || !Number.isInteger(index) || index < 1 || index > images.length || typeof source !== 'string' || !source) {
				throw invalid('structuredContent 的图片描述无效：imageIndex 或 source 不正确');
			}
			const image = images[index - 1]!;
			if (linked.has(image)) throw invalid('structuredContent 重复引用了同一张图片');
			linked.add(image);
			return { ...image, source };
		}
		return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, visit(item)]));
	};
	const result = visit(value);
	if (linked.size !== images.length) throw invalid('structuredContent 的图片描述与 content 图片块不一致');
	return result;
}

/** 只返回 content 图片、没有结构化图片描述的工具保持原行为；一旦声明就必须完整关联。 */
function hasImageDescription(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasImageDescription);
	if (typeof value !== 'object' || value === null) return false;
	const record = value as Record<string, unknown>;
	return 'imageIndex' in record || Object.values(record).some(hasImageDescription);
}
