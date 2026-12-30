import { officeFormat } from '../workbench/office.ts';

/** 工作台里能直接预览的附件类型；其他类型点击后仍按下载处理。 */
export function canPreviewAttachment(mimeType: string | undefined): boolean {
	if (!mimeType) return false;
	return officeFormat(mimeType) !== undefined
		|| mimeType === 'application/pdf'
		|| mimeType === 'application/json'
		|| mimeType === 'application/xml'
		|| mimeType === 'application/xhtml+xml'
		|| mimeType.startsWith('text/')
		|| mimeType.startsWith('image/')
		|| mimeType.startsWith('audio/')
		|| mimeType.startsWith('video/');
}
