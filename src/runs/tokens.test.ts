import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateItemTokens, estimateTokens } from './tokens.ts';

/** 3000 个字节的假二进制，编码成 base64（4000 个字符）。 */
const BINARY = Buffer.alloc(3000, 7).toString('base64');
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** 一项输入序列化后的字节数按 4 算，是没有 base64 修正时的估算。 */
const plain = (item: object) => Math.floor(Buffer.byteLength(JSON.stringify(item), 'utf8') / 4);

test('普通内容的估算不变：按序列化后的字节数 / 4', () => {
	const text = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好，这是一段普通的文字。'.repeat(20) }] };
	assert.equal(estimateItemTokens(text), plain(text));
	// 短字符串不是 base64。
	const short = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'abc123' }] };
	assert.equal(estimateItemTokens(short), plain(short));
});

test('不按 base64 特征改估算：裸串、data: 地址和重复的文本都按序列化后的字节算', () => {
	// 上下文里的图片是 resource: 引用，内容到发请求前才换成 data: 地址；这里估的是换之前的那一份。
	// 真要按二进制估，从 attachments 表的类型和大小取，不在序列化后的文本里找特征。
	const raw = { type: 'function_call_output', call_id: 'c1', output: BINARY };
	assert.equal(estimateItemTokens(raw), plain(raw));
	const dataUrl = { type: 'input_file', file_data: `data:application/pdf;base64,${BINARY}` };
	assert.equal(estimateItemTokens(dataUrl), plain(dataUrl));
	// 'S'.repeat(160_000) 全是 base64 字符：压缩用例里的长摘要就是这种，认错了估算会低四分之一。
	const repeated = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'S'.repeat(160_000) }] };
	assert.equal(estimateItemTokens(repeated), plain(repeated));
});

test('图片按尺寸估，不叠加 base64 的修正', () => {
	// 1×1 的 PNG：一个小块。改动前后都是 10。
	const image = { type: 'input_image', image_url: PNG_1X1 };
	assert.equal(estimateItemTokens(image), 10);
	// 两张图片各自按尺寸算。
	const two = { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: PNG_1X1 }, { type: 'input_image', image_url: PNG_1X1 }] };
	assert.equal(estimateItemTokens(two), 33);
	// 读不出尺寸的假图片数据按固定值 1944，不因为解码而变。
	const unknown = { type: 'input_image', image_url: `data:image/png;base64,${BINARY}` };
	assert.equal(estimateItemTokens(unknown), plain(unknown) + 1944 - Math.floor(Buffer.byteLength(unknown['image_url'], 'utf8') / 4));
});

test('估算不会变成负数', () => {
	const tiny = { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' };
	assert.ok(estimateItemTokens(tiny) >= 0);
});

test('一组输入的合计等于逐项相加', () => {
	const items = [
		{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] },
		{ type: 'function_call_output', call_id: 'c1', output: BINARY },
		{ type: 'input_image', image_url: PNG_1X1 },
	];
	assert.equal(estimateTokens(items), items.reduce((sum, item) => sum + estimateItemTokens(item), 0));
});
