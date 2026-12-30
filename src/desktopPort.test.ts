import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listenOnRuntimePort, readSavedPort, writeSavedPort } from './desktopPort.ts';

async function withTempDirectory(run: (directory: string) => Promise<void> | void): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), 'reman-desktop-port-'));
	try {
		await run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test('桌面端口：给的端口不是 0 就直接用，不看记录文件', async () => {
	const calls: (number | undefined)[] = [];
	const server = { listen: async (port?: number) => { calls.push(port); return port ?? 0; } };
	assert.equal(await listenOnRuntimePort(server, 6001, join(tmpdir(), '不存在的目录', 'desktop-port')), 6001);
	assert.deepEqual(calls, [6001]);
});

test('桌面端口：--port 0 先沿用记下的端口，重开桌面端本地存储不换源', () =>
	withTempDirectory(async directory => {
		const file = join(directory, 'desktop-port');
		writeSavedPort(file, 58970);
		assert.equal(readSavedPort(file), 58970);
		const calls: (number | undefined)[] = [];
		const server = { listen: async (port?: number) => { calls.push(port); return port ?? 0; } };
		assert.equal(await listenOnRuntimePort(server, 0, file), 58970);
		assert.deepEqual(calls, [58970]);
	}));

test('桌面端口：记下的端口被占用（EADDRINUSE）就退回让系统挑', () =>
	withTempDirectory(async directory => {
		const file = join(directory, 'desktop-port');
		writeSavedPort(file, 58970);
		const calls: (number | undefined)[] = [];
		const server = {
			listen: async (port?: number) => {
				calls.push(port);
				if (port === 58970) throw Object.assign(new Error('端口被占'), { code: 'EADDRINUSE' });
				return 60188;
			},
		};
		assert.equal(await listenOnRuntimePort(server, 0, file), 60188);
		assert.deepEqual(calls, [58970, 0]);
	}));

test('桌面端口：试记下的端口时其他错误照样抛出来', () =>
	withTempDirectory(async directory => {
		const file = join(directory, 'desktop-port');
		writeSavedPort(file, 58970);
		const server = {
			listen: async () => {
				throw Object.assign(new Error('没有权限'), { code: 'EACCES' });
			},
		};
		await assert.rejects(listenOnRuntimePort(server, 0, file), { code: 'EACCES' });
	}));

test('桌面端口：记录文件不在或内容不是端口就当没有', () =>
	withTempDirectory(directory => {
		const file = join(directory, 'desktop-port');
		assert.equal(readSavedPort(file), undefined);
		writeFileSync(file, '不是数字\n');
		assert.equal(readSavedPort(file), undefined);
		writeFileSync(file, '1e3\n');
		assert.equal(readSavedPort(file), undefined);
		writeFileSync(file, '70000\n');
		assert.equal(readSavedPort(file), undefined);
		writeFileSync(file, '0\n');
		assert.equal(readSavedPort(file), undefined);
	}));
