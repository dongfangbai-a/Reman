import assert from 'node:assert/strict';
import { test } from 'node:test';
import { textOf, thinkingLabel } from './contextPreviewText.ts';

const summary = (text: string) => ({ type: 'summary_text', text });

test('思考预览优先显示正文，保留原来的一行格式', () => {
	assert.equal(thinkingLabel({
		content: [{ type: 'reasoning_text', text: '正文开头\n' }, { type: 'reasoning_text', text: '继续' }],
		summary: [summary('不抢正文')],
	}), '思考：正文开头 继续');
});

test('思考正文为空时只预览第一条非空摘要', () => {
	for (const content of [undefined, [], ' \n ', [{ type: 'reasoning_text', text: ' \n ' }]]) {
		assert.equal(thinkingLabel({
			content,
			summary: [null, summary(' \n '), summary('**第一条摘要**'), summary('第二条摘要')],
			encrypted_content: 'opaque-fixture',
		}), '思考：第一条摘要');
	}
});

test('只有加密内容时标明无文本，不用密文填充标题', () => {
	assert.equal(thinkingLabel({ content: [], summary: [], encrypted_content: 'opaque-fixture' }), '思考：无可预览文本');
});

test('长摘要仍截为一行，不影响其他预览行的图片占位', () => {
	assert.equal(thinkingLabel({ summary: [summary(`开头\n${'字'.repeat(350)}`)] }), `思考：开头 ${'字'.repeat(297)}…`);
	assert.equal(textOf({ content: [{ type: 'input_text', text: '看到' }, { type: 'input_image', image_url: '[Image | image/png | 12.3 KB]' }] }),
		'看到 [Image | image/png | 12.3 KB]');
});
