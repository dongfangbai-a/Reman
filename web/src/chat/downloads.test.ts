import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearDownloaded, isDownloaded, markDownloaded } from './downloads.ts';

test('下载过的附件按地址或本地路径记住，重复标记不重复，最多保留最近 200 个', () => {
	try {
		markDownloaded('/v1/messages/1/attachments/0');
		markDownloaded('/v1/messages/1/attachments/1');
		markDownloaded('/v1/messages/1/attachments/0');
		assert.equal(isDownloaded('/v1/messages/1/attachments/0'), true);
		assert.equal(isDownloaded('/v1/messages/1/attachments/1'), true);
		assert.equal(isDownloaded('/v1/messages/2/attachments/0'), false);
		markDownloaded('/data/resources/attachments/a/report.pdf');
		assert.equal(isDownloaded('/data/resources/attachments/a/report.pdf'), true);
		for (let index = 0; index <= 200; index++) markDownloaded(`/v1/messages/3/attachments/${index}`);
		assert.equal(isDownloaded('/v1/messages/3/attachments/200'), true);
		assert.equal(isDownloaded('/v1/messages/1/attachments/0'), false, '太早的地址被清掉');
	} finally {
		clearDownloaded();
	}
});
