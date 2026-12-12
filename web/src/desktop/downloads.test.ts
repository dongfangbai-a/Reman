import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { clearDesktopDownload, currentDesktopDownload, desktopEventToNotice, notifyDesktopDownload } from './downloads.ts';

test('本地保存很快时，不先闪一帧“正在下载”，直接显示已下载', async () => {
	try {
		notifyDesktopDownload({ name: 'a.txt', state: 'downloading' });
		assert.equal(currentDesktopDownload(), undefined);
		notifyDesktopDownload({ name: 'a.txt', state: 'downloaded', path: '/tmp/a.txt' });
		assert.equal(currentDesktopDownload()?.state, 'downloaded');
		await delay(350);
		assert.equal(currentDesktopDownload()?.state, 'downloaded', '待发布的下载中状态不能再盖回来');
	} finally {
		clearDesktopDownload();
	}
});

test('失败提示不会被等待发布的下载中盖回去', async () => {
	try {
		notifyDesktopDownload({ name: 'a.txt', state: 'downloading' });
		assert.equal(currentDesktopDownload(), undefined);
		notifyDesktopDownload({ name: 'a.txt', state: 'failed' });
		assert.equal(currentDesktopDownload()?.state, 'failed');
		await delay(350);
		assert.equal(currentDesktopDownload()?.state, 'failed', '待发布的下载中状态不能盖回来');
	} finally {
		clearDesktopDownload();
	}
});

test('清掉下载提示时，等待发布的下载中也一起清掉', async () => {
	try {
		notifyDesktopDownload({ name: 'a.txt', state: 'downloading' });
		clearDesktopDownload();
		await delay(350);
		assert.equal(currentDesktopDownload(), undefined);
	} finally {
		clearDesktopDownload();
	}
});

test('Rust 事件载荷能转成提示：缺的字段是 null', () => {
	const failed = desktopEventToNotice({ state: 'failed', name: 'a.txt', path: null });
	assert.equal(failed.path, null);
	const started = desktopEventToNotice({ state: 'downloading', name: 'a.txt', path: null });
	assert.equal(started.path, null);
});

test('保存超过 300ms 时才显示“正在下载”，完成后立即变成已下载', async () => {
	try {
		notifyDesktopDownload({ name: 'big.bin', state: 'downloading' });
		assert.equal(currentDesktopDownload(), undefined);
		await delay(350);
		assert.equal(currentDesktopDownload()?.state, 'downloading');
		notifyDesktopDownload({ name: 'big.bin', state: 'downloaded', path: '/tmp/big.bin' });
		assert.equal(currentDesktopDownload()?.state, 'downloaded');
	} finally {
		clearDesktopDownload();
	}
});
