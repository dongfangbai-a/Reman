import assert from 'node:assert/strict';
import { test } from 'node:test';
import { notificationTargetPath, parseNotificationDirective } from './notificationDirective.ts';

test('通知点击指令：解析 __notify，校验路径和字段', () => {
	const encode = (value: unknown) => `?__notify=${encodeURIComponent(JSON.stringify(value))}`;
	assert.deepEqual(parseNotificationDirective(encode({ path: '/members/M_1', overview: true })), { path: '/members/M_1', overview: true });
	assert.deepEqual(parseNotificationDirective(encode({ terminalId: 'T_1' })), { terminalId: 'T_1' });
	assert.deepEqual(parseNotificationDirective(encode({ path: '/as/H_1/direct/M_2?message=5' })), { path: '/as/H_1/direct/M_2?message=5' });
	assert.equal(parseNotificationDirective(encode({ path: '/runtimes', overview: true })), undefined);
	assert.equal(parseNotificationDirective(encode({ path: '//evil.example' })), undefined);
	assert.equal(parseNotificationDirective(encode({ path: 'https://evil.example' })), undefined);
	assert.equal(parseNotificationDirective('?__notify=not-json'), undefined);
	assert.equal(parseNotificationDirective('?__notify=null'), undefined);
	assert.equal(parseNotificationDirective('?__notify=[]'), undefined);
	assert.equal(parseNotificationDirective('?__notify=' + encodeURIComponent(JSON.stringify({ overview: false }))), undefined);
	assert.equal(parseNotificationDirective(''), undefined);
	assert.equal(parseNotificationDirective('?other=1'), undefined);
});

test('通知点击目标路径：有 path 用 path，没有时用回退路径，接管只有终端时不跳走', () => {
	assert.equal(notificationTargetPath({ path: '/members/M_1' }, '/saved'), '/members/M_1');
	assert.equal(notificationTargetPath({ terminalId: 'T_1' }, '/saved'), '/saved');
	assert.equal(notificationTargetPath({ terminalId: 'T_1' }), undefined);
	assert.equal(notificationTargetPath({ overview: true }), undefined);
	assert.equal(notificationTargetPath({ path: '/runtimes', terminalId: 'T_1' }), undefined);
	assert.equal(notificationTargetPath({ path: '/runtimes', terminalId: 'T_1' }, '/saved'), '/saved');
});
