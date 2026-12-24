import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updateDateLabel, updateProgress, updateStatusLabel, type IDesktopUpdateStatus } from './update.ts';

const status = (change: Partial<IDesktopUpdateStatus>): IDesktopUpdateStatus => ({
	phase: 'idle', version: null, currentVersion: null, notes: null, date: null, downloadedBytes: 0, totalBytes: null, file: null, error: null, ...change,
});

test('更新状态只在需要行动时出现在标题栏，检查中和已是最新都不显示', () => {
	assert.equal(updateStatusLabel(undefined), undefined);
	assert.equal(updateStatusLabel(status({})), undefined);
	assert.equal(updateStatusLabel(status({ phase: 'checking' })), undefined);
	assert.equal(updateStatusLabel(status({ phase: 'available', version: '0.2.0' })), '有新版本 0.2.0');
	assert.equal(updateStatusLabel(status({ phase: 'downloading', downloadedBytes: 512, totalBytes: 2048 })), '下载 25%');
	assert.equal(updateStatusLabel(status({ phase: 'downloading' })), '正在下载更新');
	assert.equal(updateStatusLabel(status({ phase: 'downloaded' })), '待重启安装');
	assert.equal(updateStatusLabel(status({ phase: 'up-to-date' })), undefined);
	assert.equal(updateStatusLabel(status({ phase: 'error' })), '更新失败');
});

test('更新下载进度只按总大小算，超过范围时夹在 0 到 1', () => {
	assert.equal(updateProgress(status({ downloadedBytes: 512, totalBytes: 2048 })), 0.25);
	assert.equal(updateProgress(status({ downloadedBytes: 4096, totalBytes: 2048 })), 1);
	assert.equal(updateProgress(status({ downloadedBytes: -1, totalBytes: 2048 })), 0);
	assert.equal(updateProgress(status({ downloadedBytes: 512 })), undefined);
	assert.equal(updateProgress(status({ downloadedBytes: 512, totalBytes: 0 })), undefined);
});

test('更新发布日期只取日期部分', () => {
	assert.equal(updateDateLabel(status({ date: '2026-12-23 18:00:00 UTC' })), '2026-12-23');
	assert.equal(updateDateLabel(status({ date: '2026-12-23T18:00:00Z' })), '2026-12-23');
	assert.equal(updateDateLabel(status({ date: '不是日期' })), undefined);
	assert.equal(updateDateLabel(status({})), undefined);
	assert.equal(updateDateLabel(undefined), undefined);
});
