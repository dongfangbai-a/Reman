import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { temporaryDirectory } from '../testing.ts';
import { DataDirectoryLock } from './lock.ts';

/** 抢锁失败时的说明文字；测试里只等很短的时间。 */
async function refusal(directory: string, waitMs = 50): Promise<string> {
	return await DataDirectoryLock.acquire(directory, waitMs).then(() => '抢到了', (error: Error) => error.message);
}

test('数据目录的锁：一个目录只有一个运行时，放开之后才能再抢', async t => {
	const directory = temporaryDirectory(t);
	const first = await DataDirectoryLock.acquire(directory);
	assert.match(await refusal(directory, 50), /已被另一个运行时占用/);
	first.release();
	first.release();
	const second = await DataDirectoryLock.acquire(directory);
	second.release();
});

test('数据目录的锁：被占时说出是哪个进程，好让人结束它', async t => {
	const directory = temporaryDirectory(t);
	const survivor = await DataDirectoryLock.acquire(directory);
	// 占着锁的运行时上次写的 runtime.json：进程号取一个肯定还在跑的（自己）。
	writeFileSync(join(directory, 'runtime.json'), JSON.stringify({ port: 6001, pid: process.pid }));
	const refusalText = await refusal(directory, 50);
	assert.ok(refusalText.includes(`进程 ${process.pid} 还在运行`), refusalText);
	assert.ok(refusalText.includes('端口 6001'), refusalText);
	assert.ok(refusalText.includes(`taskkill /pid ${process.pid} /f`), refusalText);
	// 记下的进程号早没了：说明只是锁还没放开，提示过几秒再启动。owner 也写成同一个过期的进程。
	writeFileSync(join(directory, 'runtime.json'), JSON.stringify({ port: 6001, pid: 999999 }));
	writeFileSync(join(directory, 'runtime.lock-owner'), JSON.stringify({ pid: 999999, startedAt: 0 }));
	assert.match(await refusal(directory, 50), /上一次的进程 999999 已经不在了/);
	survivor.release();
});

test('数据目录的锁：上一个运行时正在退出时，提示里写明', async t => {
	const directory = temporaryDirectory(t);
	const survivor = await DataDirectoryLock.acquire(directory, 50);
	writeFileSync(join(directory, 'runtime.json'), JSON.stringify({ port: 6001, pid: process.pid }));
	writeFileSync(join(directory, 'runtime.lock-owner'), JSON.stringify({ pid: process.pid, startedAt: Date.now(), stopping: true }));
	assert.match(await refusal(directory, 50), /进程 \d+ 正在退出，锁放开前请稍等/);
	survivor.release();
});

test('数据目录的锁：过期的 owner 文件不影响抢锁', async t => {
	const directory = temporaryDirectory(t);
	const owner = join(directory, 'runtime.lock-owner');
	writeFileSync(owner, JSON.stringify({ pid: 999999, startedAt: 0 }));
	const lock = await DataDirectoryLock.acquire(directory, 50);
	lock.release();
	assert.equal(existsSync(owner), false);
});
