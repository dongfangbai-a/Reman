import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyCommand, type IHistoryInput } from './history.ts';

function input(change: Partial<IHistoryInput>): IHistoryInput {
	return { key: 'ArrowUp', value: '', composing: false, hasAttachments: false, modifier: false, count: 5, index: undefined, ...change };
}

test('空输入框按上键翻出最近一条，按下键不动', () => {
	assert.deepEqual(historyCommand(input({})), { kind: 'show', index: 0 });
	assert.equal(historyCommand(input({ key: 'ArrowDown' })), undefined);
});

test('输入框里有字时不翻历史，上下键还是移动光标', () => {
	assert.equal(historyCommand(input({ value: '好的' })), undefined);
	assert.equal(historyCommand(input({ key: 'ArrowDown', value: '好的' })), undefined);
});

test('没有历史、或者带着附件时，空输入框按上键也不翻', () => {
	assert.equal(historyCommand(input({ count: 0 })), undefined);
	assert.equal(historyCommand(input({ hasAttachments: true })), undefined);
});

test('输入法在拼音时输入框里可能没字，这时不翻历史', () => {
	assert.equal(historyCommand(input({ composing: true })), undefined);
	assert.equal(historyCommand(input({ composing: true, key: 'ArrowDown', index: 0 })), undefined);
	assert.equal(historyCommand(input({ composing: true, index: 1 })), undefined);
});

test('翻历史中上下键继续翻，框里有字也跟着翻', () => {
	assert.deepEqual(historyCommand(input({ value: '翻出来的', index: 0 })), { kind: 'show', index: 1 });
	assert.deepEqual(historyCommand(input({ value: '翻出来的', index: 1 })), { kind: 'show', index: 2 });
	assert.deepEqual(historyCommand(input({ key: 'ArrowDown', value: '翻出来的', index: 2 })), { kind: 'show', index: 1 });
});

test('最早一条再往上什么都不做，也不让光标跳；最近一条再往下收回历史', () => {
	assert.deepEqual(historyCommand(input({ index: 4 })), { kind: 'consume' });
	assert.deepEqual(historyCommand(input({ key: 'ArrowDown', index: 0 })), { kind: 'clear' });
	assert.deepEqual(historyCommand(input({ key: 'Escape', index: 3 })), { kind: 'clear' });
});

test('按左右键、Home、End 就退出翻历史，文字留着', () => {
	for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
		assert.deepEqual(historyCommand(input({ key, index: 2 })), { kind: 'exit' }, key);
	}
	// 没在翻历史时这些键照常，不受影响。
	assert.equal(historyCommand(input({ key: 'ArrowLeft' })), undefined);
});

test('带 Ctrl、Shift、Alt 的组合键不翻历史：那是选择和移动光标', () => {
	assert.equal(historyCommand(input({ modifier: true })), undefined);
	assert.equal(historyCommand(input({ modifier: true, key: 'ArrowDown' })), undefined);
	// 已经在翻历史时按组合键就退出翻历史，光标照常走。
	assert.deepEqual(historyCommand(input({ modifier: true, index: 1 })), { kind: 'exit' });
});

test('别有关系的键不受影响', () => {
	assert.equal(historyCommand(input({ key: 'Enter' })), undefined);
	assert.equal(historyCommand(input({ key: 'a', index: 1 })), undefined);
});
