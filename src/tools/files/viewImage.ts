import { readFileSync, statSync } from 'node:fs';
import { invalid } from '../../common/errors.ts';
import { detectImage, type IInputImage, type IToolImage, type Resources } from '../../resources/resources.ts';
import { resolveToolPath } from '../paths.ts';
import type { ITool } from '../tools.ts';

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** 一张图片的结果：读到了就有 image，读不了时 error 写原因。 */
export interface IViewedImage {
	readonly path: string;
	readonly image?: IToolImage;
	readonly error?: string;
}

/** 看本地图片：图片放进工具结果，模型直接看到。 */
export function createViewImageTool(resources: Resources): ITool<IViewedImage[]> {
	return {
		name: 'view_image',
		label: '查看图片',
		progressive: true,
		description: 'View local images (png, jpeg, gif, webp). Several images can be viewed in one call.',
		parameters: {
			type: 'object',
			properties: {
				paths: { type: 'array', items: { type: 'string' }, description: `Image paths; relative paths are resolved from the working directory; at most ${MAX_IMAGES} images` },
			},
			required: ['paths'],
			additionalProperties: false,
		},
		returns: '{ path: string; image?: InputImage; error?: string }[]',
		defaultPolicy: 'allow',
		execute(context, args) {
			const results = imagePaths(context.workingDirectory, args['paths']).map((absolute): IViewedImage => {
				const read = readImage(absolute);
				return typeof read === 'string' ? { path: absolute, error: read } : { path: absolute, image: resources.toolImage(read, absolute) };
			});
			if (results.every(result => !result.image)) throw invalid(results.map(result => `${result.path}: ${result.error}`).join('\n'));
			return results;
		},
		format(results) {
			const images: IInputImage[] = [];
			const lines = results.map(result => {
				if (!result.image) return `${result.path}: ${result.error}`;
				images.push(result.image);
				return `${result.path}: image ${images.length}`;
			});
			return { text: lines.join('\n'), images };
		},
	};
}

/** 图片的绝对路径，相对路径从工作目录算起；参数不对时报错。 */
function imagePaths(workingDirectory: string, paths: unknown): string[] {
	if (!Array.isArray(paths) || paths.length === 0 || !paths.every(path => typeof path === 'string' && path.trim())) {
		throw invalid('paths must be a non-empty array of paths');
	}
	if (paths.length > MAX_IMAGES) throw invalid(`At most ${MAX_IMAGES} images can be viewed in one call`);
	return paths.map(path => resolveToolPath(workingDirectory, path as string));
}

/** 读一张图片；读不了时返回原因。 */
function readImage(path: string): Buffer | string {
	let size: number;
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return 'Not a file';
		size = stat.size;
	} catch {
		return 'File does not exist';
	}
	if (size > MAX_IMAGE_BYTES) return `Image too large; the maximum is ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
	const bytes = readFileSync(path);
	if (!detectImage(bytes)) return 'Unsupported image format (png, jpeg, gif and webp only)';
	return bytes;
}
