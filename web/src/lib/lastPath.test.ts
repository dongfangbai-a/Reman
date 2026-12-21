import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRestorablePath } from './lastPath.ts';

test('上次页面：只接受站内普通路径，拒绝外链、协议相对地址和运行时管理页', () => {
	assert.equal(isRestorablePath('/members/m-1'), true);
	assert.equal(isRestorablePath('/settings/models?tab=1'), true);
	assert.equal(isRestorablePath('/'), true);
	assert.equal(isRestorablePath('/runtimes'), false);
	assert.equal(isRestorablePath('/runtimes?x=1'), false);
	assert.equal(isRestorablePath('/runtimes#x'), false);
	assert.equal(isRestorablePath('/runtimes/'), false);
	assert.equal(isRestorablePath('//evil.example'), false);
	assert.equal(isRestorablePath('https://evil.example'), false);
	assert.equal(isRestorablePath('members/m-1'), false);
	assert.equal(isRestorablePath(''), false);
	assert.equal(isRestorablePath(null), false);
	assert.equal(isRestorablePath(undefined), false);
});
