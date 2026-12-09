import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IDraftAttachment } from './attachments.ts';
import { recordSent, toDraftAttachments, useSentHistory } from './sentHistory.ts';

function attachment(attachmentId: string, image = false): IDraftAttachment {
	return {
		localId: attachmentId, name: `${attachmentId}.png`, size: 1024, image, previewUrl: undefined, status: 'done', progress: 1,
		attachmentId, resourceId: `R_${attachmentId}`, error: undefined,
	};
}

function history(key: string) {
	return useSentHistory.getState().history[key] ?? [];
}

function texts(key: string) {
	return history(key).map(entry => entry.text);
}

/** 每个用例从空的历史开始。 */
function reset() {
	useSentHistory.setState({ history: {} });
}

test('按输入框分开记：对话、时间线、别的视角各是各的，翻不到对方的消息', () => {
	reset();
	try {
		recordSent('M_a|direct:M_b', { text: '私聊里的', attachments: [] });
		recordSent('M_a|group:G_1', { text: '群里的', attachments: [] });
		recordSent('M_c|direct:M_b', { text: '别的视角的', attachments: [] });
		recordSent('timeline|M_b', { text: '时间线里的', attachments: [] });
		assert.deepEqual(texts('M_a|direct:M_b'), ['私聊里的']);
		assert.deepEqual(texts('M_a|group:G_1'), ['群里的']);
		assert.deepEqual(texts('M_c|direct:M_b'), ['别的视角的']);
		assert.deepEqual(texts('timeline|M_b'), ['时间线里的']);
		// 没发过消息的输入框没有历史。
		assert.deepEqual(texts('M_a|direct:M_z'), []);
	} finally {
		reset();
	}
});

test('新的在前，连着发同一句只留一条，时间换成这次发的', () => {
	reset();
	try {
		recordSent('timeline|M_a', { text: '收到', attachments: [] });
		const first = history('timeline|M_a')[0]!.sentAt;
		recordSent('timeline|M_a', { text: '好的', attachments: [] });
		recordSent('timeline|M_a', { text: '好的', attachments: [] });
		assert.deepEqual(texts('timeline|M_a'), ['好的', '收到']);
		assert.ok(history('timeline|M_a')[0]!.sentAt >= first);
		// 隔开的不合并：发过 A、B 再发 A，三条都在。
		recordSent('timeline|M_a', { text: '收到', attachments: [] });
		assert.deepEqual(texts('timeline|M_a'), ['收到', '好的', '收到']);
	} finally {
		reset();
	}
});

test('带附件的一起记，附件不同就不算重复', () => {
	reset();
	try {
		recordSent('timeline|M_a', { text: '看下', attachments: [attachment('A_1', true)] });
		recordSent('timeline|M_a', { text: '看下', attachments: [attachment('A_1', true)] });
		assert.equal(history('timeline|M_a').length, 1);
		recordSent('timeline|M_a', { text: '看下', attachments: [attachment('A_2')] });
		assert.equal(history('timeline|M_a').length, 2);
		assert.deepEqual(history('timeline|M_a')[1]!.attachments.map(item => item.attachmentId), ['A_1']);
	} finally {
		reset();
	}
});

test('翻出来的附件是可以直接发出去的草稿附件：不重新上传，图片有资源地址', () => {
	reset();
	try {
		recordSent('timeline|M_a', { text: '看下这个', attachments: [attachment('A_1', true), attachment('A_2')] });
		const drafts = toDraftAttachments(history('timeline|M_a')[0]!.attachments);
		assert.deepEqual(drafts.map(item => item.status), ['done', 'done']);
		assert.deepEqual(drafts.map(item => item.attachmentId), ['A_1', 'A_2']);
		assert.deepEqual(drafts.map(item => item.localId), ['A_1#0', 'A_2#1']);
		assert.equal(drafts[0]!.previewUrl, '/v1/resources?id=R_A_1');
		// 不是图片的没有预览地址。
		assert.equal(drafts[1]!.previewUrl, undefined);
		// 同一条消息里同一张附件出现两次时，localId 也不能重名：重名的 React key 和按 id 改状态都会乱。
		const sent = history('timeline|M_a')[0]!.attachments;
		const twice = toDraftAttachments([sent[0]!, sent[0]!]);
		assert.deepEqual(twice.map(item => item.localId), ['A_1#0', 'A_1#1']);
	} finally {
		reset();
	}
});

test('没有文字的不记，太长的也不记：翻历史是为了重发一句话', () => {
	reset();
	try {
		recordSent('timeline|M_a', { text: '   ', attachments: [attachment('A_1')] });
		assert.equal(history('timeline|M_a').length, 0);
		recordSent('timeline|M_a', { text: 'x'.repeat(1001), attachments: [] });
		assert.equal(history('timeline|M_a').length, 0);
		recordSent('timeline|M_a', { text: `  ${'x'.repeat(1000)}  `, attachments: [] });
		assert.equal(history('timeline|M_a').length, 1);
	} finally {
		reset();
	}
});

test('每个输入框最多留 30 条，超过时丢最早的', () => {
	reset();
	try {
		for (let index = 0; index < 60; index++) recordSent('timeline|M_a', { text: `第 ${index} 条`, attachments: [] });
		const kept = texts('timeline|M_a');
		assert.equal(kept.length, 30);
		assert.deepEqual([kept[0], kept.at(-1)], ['第 59 条', '第 30 条']);
	} finally {
		reset();
	}
});

test('留历史的输入框不超过 100 个，最久没发过消息的丢掉', () => {
	reset();
	try {
		for (let index = 0; index < 101; index++) recordSent(`timeline|M_${index}`, { text: '收到', attachments: [] });
		assert.deepEqual(texts('timeline|M_0'), []);
		assert.deepEqual(texts('timeline|M_100'), ['收到']);
		// 发过消息的输入框会挪到最后，所以 M_1 再发一次就留下来了；之后新开一个输入框，丢的是 M_2。
		recordSent('timeline|M_1', { text: '又说一句', attachments: [] });
		assert.deepEqual(texts('timeline|M_1'), ['又说一句', '收到']);
		recordSent('timeline|M_101', { text: '收到', attachments: [] });
		assert.deepEqual(texts('timeline|M_2'), []);
		assert.deepEqual(texts('timeline|M_101'), ['收到']);
	} finally {
		reset();
	}
});

test('全部历史的总字数超过上限时从最旧的丢', () => {
	reset();
	try {
		// 7 个输入框各 30 条 1000 字，一共 21 万字，超过 20 万（每记一条都过一遍上限，边记边丢）。
		const long = 'x'.repeat(1000);
		const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(name => `timeline|M_${name}`);
		for (const key of keys) {
			for (let index = 0; index < 30; index++) recordSent(key, { text: `${index}${long}`.slice(0, 1000), attachments: [] });
		}
		recordSent('timeline|M_h', { text: long, attachments: [] });
		const total = Object.values(useSentHistory.getState().history).flat().reduce((sum, entry) => sum + entry.text.length, 0);
		assert.ok(total <= 200_000, `总共 ${total} 字`);
		// 丢的是最旧的：最早的输入框只剩下最近几条，它最早的那条已经不在了。
		assert.ok(texts(keys[0]!).length < 30);
		assert.ok(!texts(keys[0]!).includes(`0${long}`.slice(0, 1000)));
		assert.deepEqual(texts('timeline|M_h'), [long]);
	} finally {
		reset();
	}
});
