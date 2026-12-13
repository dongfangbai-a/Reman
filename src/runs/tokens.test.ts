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

test('data: 地址里的 base64 按解码后的字节算：3000 字节算 750 token，不是 1000', () => {
	// 前缀和逗号之前的部分原样算，逗号之后按解码后的字节算。
	const dataUrl = { type: 'input_file', file_data: `data:application/pdf;base64,${BINARY}` };
	assert.equal(plain(dataUrl), 1016);
	assert.equal(estimateItemTokens(dataUrl), 766);
	// 一段里两个地址各算各的，不会只算一个或算两遍。
	const both = { type: 'function_call_output', call_id: 'c1', output: [`data:application/pdf;base64,${BINARY}`, `data:text/plain;base64,${BINARY}`] };
	assert.equal(estimateItemTokens(both), plain(both) - 2 * 250);
	// 短的地址按原样算。
	const short = { type: 'input_file', file_data: 'data:text/plain;base64,aGVsbG8=' };
	assert.equal(estimateItemTokens(short), plain(short));
});

test('裸的 base64 串和重复的文本不按二进制算：字符上分不开，认错了长文本的估算会低四分之一', () => {
	const raw = { type: 'function_call_output', call_id: 'c1', output: BINARY };
	assert.equal(estimateItemTokens(raw), plain(raw));
	// 'S'.repeat(160_000) 全是 base64 字符：压缩用例里的长摘要就是这种。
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
