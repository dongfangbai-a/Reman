import type { IAttachment } from '../api/types.ts';

/** 按文件路径（发出消息的附件）猜是不是图片：看扩展名。 */
export const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** 按路径判断附件种类：发出的消息里附件只有路径。 */
export function attachmentKindOfPath(path: string): IAttachment['kind'] {
	return IMAGE_PATH.test(path) ? 'image' : 'file';
}

/** 附件数量的说明，例如「2 张图片 · 1 个文件」。 */
export function attachmentLabel(kinds: readonly IAttachment['kind'][]): string {
	const images = kinds.filter(kind => kind === 'image').length;
	const files = kinds.length - images;
	return [images > 0 && `${images} 张图片`, files > 0 && `${files} 个文件`].filter(Boolean).join(' · ');
}
