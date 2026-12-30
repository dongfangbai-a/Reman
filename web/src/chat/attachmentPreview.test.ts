import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPreviewAttachment } from './attachmentPreview.ts';

test('附件可预览类型：现代 Office、PDF、文本、图片和音视频可在工作台打开，旧版和带宏文件仍下载', () => {
	assert.equal(canPreviewAttachment('text/plain'), true);
	assert.equal(canPreviewAttachment('text/markdown'), true);
	assert.equal(canPreviewAttachment('text/html'), true);
	assert.equal(canPreviewAttachment('application/pdf'), true);
	assert.equal(canPreviewAttachment('application/json'), true);
	assert.equal(canPreviewAttachment('application/xml'), true);
	assert.equal(canPreviewAttachment('application/xhtml+xml'), true);
	assert.equal(canPreviewAttachment('image/svg+xml'), true);
	assert.equal(canPreviewAttachment('audio/mpeg'), true);
	assert.equal(canPreviewAttachment('video/mp4'), true);
	assert.equal(canPreviewAttachment('application/octet-stream'), false);
	assert.equal(canPreviewAttachment('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), true);
	assert.equal(canPreviewAttachment('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), true);
	assert.equal(canPreviewAttachment('application/vnd.openxmlformats-officedocument.presentationml.presentation'), true);
	assert.equal(canPreviewAttachment('application/vnd.ms-excel'), false);
	assert.equal(canPreviewAttachment('application/vnd.ms-excel.sheet.macroEnabled.12'), false);
	assert.equal(canPreviewAttachment(undefined), false);
});
