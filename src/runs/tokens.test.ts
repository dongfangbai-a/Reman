import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { estimateSize } from '../resources/imageSize.ts';
import { estimateItemTokens, estimateTokens, fingerprint, unitTokens } from './tokens.ts';

/** 3000 个字节的假二进制，编码成 base64（4000 个字符）。 */
const BINARY = Buffer.alloc(3000, 7).toString('base64');
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('只估实际内容，同一项分片、ID、状态、JSON 转义不增加开销', () => {
	const text = '你好🙂"\\n'.repeat(100);
	const message = { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
	assert.equal(estimateItemTokens(message), 4 + Math.ceil(Buffer.byteLength(text) / 4));
	assert.equal(estimateItemTokens({ ...message, id: BINARY, status: 'completed', content: Array.from(text, text => ({ type: 'input_text', text })) }), estimateItemTokens(message));
	assert.equal(estimateItemTokens({ ...message, content: [{ type: 'refusal', refusal: text }] }), estimateItemTokens(message));
	assert.equal(estimateItemTokens({ type: 'function_call', name: 'x', namespace: 'ab', arguments: text, call_id: BINARY }), 4 + Math.ceil((Buffer.byteLength(text) + 3) / 4));
	assert.equal(estimateItemTokens({ type: 'message', content: 'x' }), 5);
});

test('实际参数、Schema、文件和长重复文本不当作图片或密文', () => {
	assert.equal(estimateItemTokens({ type: 'function_call_output', call_id: 'c1', output: BINARY }), 1004);
	assert.ok(estimateItemTokens({ type: 'function', parameters: { enum: [BINARY] } }) > 1000);
	assert.ok(estimateItemTokens({ type: 'input_file', file_data: BINARY }) > 1000);
	assert.equal(estimateItemTokens({ type: 'message', content: [{ type: 'input_text', text: 'S'.repeat(160_000) }] }), 40_004);
	assert.ok(estimateItemTokens({ type: 'unknown', content: BINARY }) >= 1000);
});

test('密文思考不重复计摘要，纯明文向上取整', () => {
	const item = { type: 'reasoning', summary: [{ type: 'summary_text', text: '思考' }] };
	assert.equal(estimateItemTokens(item), 2);
	assert.equal(estimateItemTokens({ ...item, encrypted_content: BINARY }), 500);
});

test('图片按出现次数和尺寸计算，资源未知时使用兜底，不叠加 Base64', () => {
	const image = { type: 'input_image', image_url: PNG_1X1 };
	assert.equal(estimateItemTokens(image), 1);
	assert.equal(estimateItemTokens({ type: 'message', content: [image, image] }), 6);
	assert.equal(estimateItemTokens({ ...image, image_url: `data:image/png;base64,${BINARY}` }), 1944);
	assert.equal(estimateItemTokens({ type: 'function_call_output', output: [image, { ...image, image_url: 'resource:picture' }] }), 1949);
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

test('完整单元与输出相同只序列化一次，摘要与原来 SHA-256 的字节和编码一致', () => {
	let calls = 0;
	const output = { type: 'message', role: 'assistant', content: '中英🙂\n"test"', toJSON() { calls++; return { ...this, toJSON: undefined }; } };
	const items = [output];
	const tokens = unitTokens('request', false, items);
	assert.equal(calls, 1);
	assert.equal(tokens.digest, createHash('sha256').update(JSON.stringify(items)).digest('base64url'));
	assert.deepEqual(tokens.output, { digest: tokens.digest, raw: estimateTokens(items) });
	assert.equal(unitTokens('request', false, []).output, undefined);
});

test('工具组逐次核对完整指纹，命中后不再序列化输出；种类、编号或正文改变必须重算', () => {
	let calls = 0;
	const call = { type: 'function_call', call_id: 'x', name: 'test', arguments: '{}', toJSON() { calls++; return { ...this, toJSON: undefined }; } };
	const result = { type: 'function_call_output', call_id: 'x', output: '甲' };
	const input = [{ type: 'message', content: '编号' }, call, result];
	const tokens = unitTokens('request', true, input);
	assert.equal(calls, 2);
	const previous = { kind: 'request', number: 1, tokens };
	assert.equal(unitTokens('request', true, input, false, previous), tokens);
	assert.equal(calls, 3);
	assert.deepEqual(tokens.output, { digest: fingerprint([call]), raw: estimateTokens([call]) });
	const changed = unitTokens('request', true, [input[0]!, call, { ...result, output: '乙' }], false, previous);
	assert.notEqual(changed.digest, tokens.digest);
	assert.deepEqual(changed.output, tokens.output);
	assert.notEqual(unitTokens('request', false, input, false, previous).output?.digest, tokens.output?.digest);
	assert.equal(unitTokens('incoming', true, input, false, previous).incoming, estimateTokens(input));
});

test('图像尺寸不在 JSON 指纹中，图片单元不能复用旧计量', () => {
	const input = (width: number) => [{ type: 'message', content: [{ type: 'input_image', image_url: 'resource:id', [estimateSize]: { width, height: 32 } }] }];
	const tokens = unitTokens('incoming', true, input(32), true);
	const previous = { kind: 'incoming', number: 1, tokens };
	const changed = unitTokens('incoming', true, input(320), true, previous);
	assert.equal(changed.digest, tokens.digest);
	assert.equal(changed.other - tokens.other, 9);
	assert.notEqual(unitTokens('incoming', true, input(32), false, previous), tokens);
});
