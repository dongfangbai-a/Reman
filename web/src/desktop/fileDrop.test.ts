import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blocksDefaultDrop, guardDesktopFileDrop } from './fileDrop.ts';

test('只有带文件或链接的拖放才挡默认动作', () => {
	assert.equal(blocksDefaultDrop(['Files']), true);
	assert.equal(blocksDefaultDrop(['text/uri-list', 'text/html', 'text/plain']), true);
	assert.equal(blocksDefaultDrop(['text/plain']), false, '页面内部的拖拽不能挡');
	assert.equal(blocksDefaultDrop([]), false);
});

function fakeWindow() {
	const listeners: { type: string; listener: (event: Event) => void; capture: boolean | undefined }[] = [];
	const captureOf = (options: boolean | AddEventListenerOptions | undefined) => typeof options === 'object' ? options.capture : options;
	const target = {
		addEventListener: (type: string, listener: (event: Event) => void, options?: boolean | AddEventListenerOptions) => {
			listeners.push({ type, listener, capture: captureOf(options) });
		},
		removeEventListener: (type: string, listener: (event: Event) => void, options?: boolean | AddEventListenerOptions) => {
			const index = listeners.findIndex(item => item.type === type && item.listener === listener && item.capture === captureOf(options));
			if (index >= 0) listeners.splice(index, 1);
		},
	} as unknown as Window;
	/** 像真的事件一样发给已注册的监听，返回默认动作有没有被挡掉。 */
	const dispatch = (type: string, types: readonly string[] | null) => {
		let prevented = false;
		const event = { dataTransfer: types === null ? null : { types }, preventDefault: () => { prevented = true; } } as unknown as Event;
		for (const item of [...listeners]) if (item.type === type) item.listener(event);
		return prevented;
	};
	return { target, listeners, dispatch };
}

test('带文件的 dragover 和 drop 都被挡掉，页面内部的拖拽不动', () => {
	const browser = fakeWindow();
	const stop = guardDesktopFileDrop(browser.target);
	try {
		assert.equal(browser.dispatch('dragover', ['Files']), true);
		assert.equal(browser.dispatch('drop', ['Files']), true);
		assert.equal(browser.dispatch('dragover', ['text/plain']), false);
		assert.equal(browser.dispatch('drop', ['text/plain']), false);
		assert.equal(browser.dispatch('drop', ['text/uri-list', 'text/plain']), true, '拖进来的链接不能让窗口跳走');
		assert.equal(browser.dispatch('drop', null), false, '没有拖放数据的事件不碰');
	} finally {
		stop();
	}
});

test('两个监听都装在捕获阶段，拆掉之后不再起作用', () => {
	const browser = fakeWindow();
	const stop = guardDesktopFileDrop(browser.target);
	assert.deepEqual(browser.listeners.map(item => [item.type, item.capture]), [['dragover', true], ['drop', true]]);
	stop();
	assert.equal(browser.listeners.length, 0);
	assert.equal(browser.dispatch('drop', ['Files']), false);
});
