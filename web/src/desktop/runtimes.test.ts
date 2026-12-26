import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canEditInstance, canRemoveInstance, canStartInstance, MAX_RUNNING_RUNTIMES, portLabel, runningCount, runtimeReturnPath, shortDataDir, statusLabel, type IRuntimeInstance } from './runtimes.ts';

const instance = (change: Partial<IRuntimeInstance>): IRuntimeInstance => ({
	id: 'rt-1', name: '演示', dataDir: 'D:\\Reman 演示', port: null, isDefault: false, active: false,
	status: 'stopped', runtimePort: null, pid: null, error: null, ...change,
});

test('运行时：运行中和正在启动的都算占用名额，到 5 个就不能再启动', () => {
	assert.equal(runningCount([instance({}), instance({ id: 'rt-2', status: 'running' }), instance({ id: 'rt-3', status: 'starting' })]), 2);
	const list = Array.from({ length: MAX_RUNNING_RUNTIMES }, (_, index) => instance({ id: `rt-${index}`, status: 'running' }));
	assert.equal(runningCount(list), MAX_RUNNING_RUNTIMES);
	assert.equal(canStartInstance(list, 'rt-0'), false);
	assert.equal(canStartInstance([...list.slice(0, MAX_RUNNING_RUNTIMES - 1), instance({ id: 'rt-4' })], 'rt-4'), true);
	assert.equal(canStartInstance([instance({ status: 'failed' }), instance({ id: 'rt-2', status: 'starting' })], 'rt-1'), true);
	assert.equal(canStartInstance([instance({ status: 'starting' })], 'rt-1'), false);
	assert.equal(canStartInstance([], 'rt-1'), false);
});

test('运行时：端口说明区分自动和固定，状态有中文说明', () => {
	assert.equal(portLabel(instance({})), '端口自动');
	assert.equal(portLabel(instance({ status: 'running', runtimePort: 60123 })), '端口自动 · 当前 60123');
	assert.equal(portLabel(instance({ port: 6100 })), '端口 6100（固定）');
	assert.equal(portLabel(instance({ port: 6100, status: 'running', runtimePort: 6100 })), '端口 6100（固定）');
	assert.deepEqual(['stopped', 'starting', 'stopping', 'running', 'failed'].map(status => statusLabel(status as IRuntimeInstance['status'])), ['未启动', '启动中', '停止中', '运行中', '启动失败']);
});

test('运行时：默认实例和当前实例不能删除，运行中的实例不能编辑', () => {
	assert.equal(canEditInstance(instance({})), true);
	assert.equal(canEditInstance(instance({ status: 'failed' })), true);
	assert.equal(canEditInstance(instance({ status: 'running' })), false);
	assert.equal(canEditInstance(instance({ isDefault: true })), false);
	assert.equal(canRemoveInstance(instance({})), true);
	assert.equal(canRemoveInstance(instance({ status: 'running' })), true);
	assert.equal(canRemoveInstance(instance({ status: 'starting' })), false);
	assert.equal(canRemoveInstance(instance({ status: 'stopping' })), false);
	assert.equal(canStartInstance([instance({ status: 'stopping' })], 'rt-1'), false);
	assert.equal(runningCount([instance({ status: 'stopping' })]), 1);
	assert.equal(canRemoveInstance(instance({ active: true })), false);
	assert.equal(canRemoveInstance(instance({ isDefault: true })), false);
});

test('运行时：返回只回到站内原路径，否则回首页', () => {
	assert.equal(runtimeReturnPath({ from: '/members/m-1' }), '/members/m-1');
	assert.equal(runtimeReturnPath({ from: '/settings/models?tab=1' }), '/settings/models?tab=1');
	assert.equal(runtimeReturnPath({ from: '/runtimes' }), '/');
	assert.equal(runtimeReturnPath({ from: '/runtimes?x=1' }), '/');
	assert.equal(runtimeReturnPath({ from: '//evil.example' }), '/');
	assert.equal(runtimeReturnPath({ from: 'https://evil.example' }), '/');
	assert.equal(runtimeReturnPath(null), '/');
	assert.equal(runtimeReturnPath('x'), '/');
});

test('运行时：卡片上的数据目录只显示最后两段，默认路径下不带用户名', () => {
	assert.equal(shortDataDir('C:\\Users\\liujia\\AppData\\Local\\Reman'), '…\\Local\\Reman');
	assert.equal(shortDataDir('F:\\RemanData\\pf1'), '…\\RemanData\\pf1');
	assert.equal(shortDataDir('F:\\pf1'), '…\\pf1');
	assert.equal(shortDataDir('D:\\Reman 演示'), '…\\Reman 演示');
	assert.equal(shortDataDir('C:\\'), 'C:\\');
	assert.equal(shortDataDir('/home/user/reman'), '…\\user\\reman');
	// 自定义目录的末两段本身就是用户名时仍会显示，这是固定取两段的取舍。
	assert.equal(shortDataDir('F:\\liujia\\Reman'), '…\\liujia\\Reman');
	assert.equal(shortDataDir('\\\\server\\share\\liujia\\Reman'), '…\\liujia\\Reman');
	assert.equal(shortDataDir('C:\\Users\\liujia\\Reman', 0), '…\\Reman');
});
