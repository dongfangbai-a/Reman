import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearDownloaded, downloadBlob, downloadFile, isDownloaded, markDownloaded } from './downloads.ts';

test('点过下载的附件按地址或本地路径记住，重复标记不重复，最多保留最近 200 个', () => {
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

function fakeBrowser() {
	const originalWindow = (globalThis as { window?: unknown }).window;
	const originalDocument = (globalThis as { document?: unknown }).document;
	const clicks: { href: string; name: string }[] = [];
	(globalThis as { window?: unknown }).window = { isTauri: false, location: { href: 'http://127.0.0.1/' }, setTimeout: (callback: () => void) => { callback(); return 0; } };
	(globalThis as { document?: unknown }).document = {
		createElement: () => {
			const link = { href: '', download: '', rel: '', style: {} as Record<string, string>, click: () => clicks.push({ href: link.href, name: link.download }), remove: () => undefined };
			return link;
		},
		body: { append: () => undefined },
	};
	return {
		clicks,
		restore: () => {
			(globalThis as { window?: unknown }).window = originalWindow;
			(globalThis as { document?: unknown }).document = originalDocument;
		},
	};
}

test('Blob 下载交给 <a download>，不等结果', () => {
	const browser = fakeBrowser();
	const originalCreate = URL.createObjectURL;
	const originalRevoke = URL.revokeObjectURL;
	let revoked = 0;
	URL.createObjectURL = () => 'blob:download';
	URL.revokeObjectURL = () => { revoked++; };
	try {
		downloadBlob('a.txt', new Blob(['x']));
		assert.equal(browser.clicks.length, 1);
		assert.equal(browser.clicks[0]!.name, 'a.txt');
		assert.equal(revoked, 1);
	} finally {
		URL.createObjectURL = originalCreate;
		URL.revokeObjectURL = originalRevoke;
		browser.restore();
	}
});

test('下载地址直接交给下载器，不探测；点过就记下来', () => {
	const browser = fakeBrowser();
	const originalFetch = globalThis.fetch;
	let fetched = 0;
	globalThis.fetch = (async () => { fetched++; throw new Error('不应该探测'); }) as typeof fetch;
	try {
		downloadFile('/v1/messages/1/attachments/0', 'a.txt');
		assert.equal(fetched, 0);
		assert.deepEqual(browser.clicks, [{ href: 'http://127.0.0.1/v1/messages/1/attachments/0', name: 'a.txt' }]);
		assert.equal(isDownloaded('/v1/messages/1/attachments/0'), true);
	} finally {
		globalThis.fetch = originalFetch;
		clearDownloaded();
		browser.restore();
	}
});

test('同一份文件连点两次只下载一份；隔 1 秒后再点可以再下', () => {
	const browser = fakeBrowser();
	const originalNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	try {
		downloadFile('/v1/messages/1/attachments/0', 'a.txt');
		downloadFile('/v1/messages/1/attachments/0', 'a.txt');
		assert.equal(browser.clicks.length, 1);
		// 时间窗内换了地址照常下载。
		downloadFile('/v1/messages/1/attachments/1', 'b.txt');
		assert.equal(browser.clicks.length, 2);
		// 过了时间窗，同一份文件可以再下一次。
		now += 1_000;
		downloadFile('/v1/messages/1/attachments/0', 'a.txt');
		assert.equal(browser.clicks.length, 3);
	} finally {
		Date.now = originalNow;
		clearDownloaded();
		browser.restore();
	}
});

test('Blob 连点两次也只保存一份；隔 1 秒后再点可以再存', () => {
	const browser = fakeBrowser();
	const originalCreate = URL.createObjectURL;
	const originalRevoke = URL.revokeObjectURL;
	const originalNow = Date.now;
	let now = 2_000_000;
	Date.now = () => now;
	URL.createObjectURL = () => 'blob:download';
	URL.revokeObjectURL = () => undefined;
	try {
		downloadBlob('a.txt', new Blob(['x']));
		downloadBlob('a.txt', new Blob(['x']));
		assert.equal(browser.clicks.length, 1);
		now += 1_000;
		downloadBlob('a.txt', new Blob(['x']));
		assert.equal(browser.clicks.length, 2);
	} finally {
		Date.now = originalNow;
		URL.createObjectURL = originalCreate;
		URL.revokeObjectURL = originalRevoke;
		clearDownloaded();
		browser.restore();
	}
});
