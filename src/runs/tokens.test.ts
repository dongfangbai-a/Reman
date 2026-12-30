import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { estimateSize } from '../resources/imageSize.ts';
import { estimateItemTokens, estimateReplayTokens, estimateTokens, fingerprint, itemEstimates, replayUsage, unitTokens } from './tokens.ts';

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
	assert.equal(estimateItemTokens({ ...item, encrypted_content: BINARY }), 49); // ceil((3000 - 650) / 48)
	for (const [length, expected] of [[800, 0], [867, 0], [868, 1], [931, 1], [932, 2], [77_476, 1198]] as const) {
		assert.equal(estimateItemTokens({ ...item, encrypted_content: 'a'.repeat(length) }), expected);
	}
});

test('原生密文以每次响应为单位，只在最后一条计量，编号、正文和工具不受影响', () => {
	const thought = { type: 'reasoning', encrypted_content: BINARY, summary: [{ type: 'summary_text', text: '不再计入' }] };
	const call = { type: 'function_call', name: 'x', arguments: '{}', call_id: '1' };
	const message = { type: 'message', content: 'ok' };
	const result = { type: 'function_call_output', call_id: '1', output: 'done' };
	const items = [message, thought, call, thought, message, result];
	const digest = fingerprint(items);
	const raw = unitTokens('request', true, items);
	assert.equal(raw.thinking, 98);
	for (const amount of [0, 73, 4_000]) {
		const usage = replayUsage(amount, 5000);
		const tokens = unitTokens('request', true, items, false, { kind: 'request', number: 1, tokens: raw }, usage);
		assert.deepEqual(itemEstimates(items, tokens.usage, true), [5, 0, 5, amount, 5, 5]);
		assert.equal(tokens.thinking, amount);
		assert.equal(tokens.other, 20);
		assert.equal(tokens.outputs, 5 + amount);
		assert.equal(tokens.toolCalls, 10);
		assert.equal(tokens.output?.raw, amount + 10);
		assert.equal(tokens.output?.digest, raw.output?.digest);
		assert.equal(tokens.digest, digest);
		assert.equal(estimateReplayTokens(items, usage, true), amount + 20);
	}
	assert.equal(fingerprint(items), digest);
	const plain = { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'abcd' }] };
	for (const usage of [replayUsage(500, 510), replayUsage(null, 510)]) {
		assert.equal(estimateReplayTokens([plain], usage), 1);
		assert.equal(estimateReplayTokens([thought, plain], usage), 50);
		assert.equal(estimateReplayTokens([message], usage), 5);
	}
});

test('总输出只扣正文和调用，编号、结果和图片另计；反推最低为零，缓存区分来源与数值', () => {
	const number = { type: 'message', role: 'user', content: 'no' };
	const thought = { type: 'reasoning', encrypted_content: BINARY };
	const message = { type: 'message', role: 'assistant', content: 'ok' };
	const call = { type: 'function_call', name: 'x', arguments: '{}', call_id: '1' };
	const result = { type: 'function_call_output', call_id: '1', output: 'done' };
	const items = [number, thought, message, call, thought, result];
	const usage = replayUsage(null, 73);
	const tokens = unitTokens('request', true, items, false, undefined, usage);
	assert.deepEqual(itemEstimates(items, tokens.usage, true), [5, 0, 5, 5, 63, 5]);
	assert.equal(tokens.thinking, 63);
	assert.equal(tokens.output?.raw, 73);
	assert.equal(tokens.outputs, 68);
	assert.equal(tokens.toolCalls, 10);
	assert.equal(estimateReplayTokens(items, usage, true), 83);
	assert.equal(estimateReplayTokens([message, thought, thought], usage), 73);
	assert.equal(estimateReplayTokens([thought, { type: 'unknown' }], usage), estimateTokens([thought, { type: 'unknown' }]));
	const previous = { kind: 'request', number: 1, tokens };
	const again = (total: number, reasoning?: number) => unitTokens('request', true, items, false, previous, replayUsage(reasoning, total));
	assert.equal(again(73), tokens);
	assert.equal(again(74).thinking, 64);
	assert.equal(again(73, 73).thinking, 73);
	assert.equal(again(73, 0).thinking, 0);
	assert.equal(again(7).thinking, 0);
	assert.equal(again(7).output?.raw, 10);
	assert.equal(again(0).thinking, 98);
	const image = { ...result, output: [{ type: 'input_image', image_url: 'resource:picture', [estimateSize]: { width: 640, height: 320 } }] };
	const withImage = unitTokens('request', true, [...items.slice(0, -1), image], true, previous, usage);
	assert.equal(withImage.thinking, 63);
	assert.equal(withImage.toolCalls, 209);
	assert.deepEqual(withImage.output, tokens.output);
});

test('思考明细优先，缺明细时只信正整数总量；非法或矛盾的实报降级', () => {
	for (const v of [-1, 1.1, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		assert.equal(replayUsage(v, 100), undefined);
		assert.equal(replayUsage(undefined, v), undefined);
	}
	assert.deepEqual(replayUsage(0, 0), { kind: 'reasoning', tokens: 0 });
	assert.deepEqual(replayUsage(10, 10), { kind: 'reasoning', tokens: 10 });
	assert.deepEqual(replayUsage(10, null), { kind: 'reasoning', tokens: 10 });
	for (const absent of [null, undefined]) {
		assert.deepEqual(replayUsage(absent, 100), { kind: 'output', tokens: 100 });
		assert.equal(replayUsage(absent, 0), undefined);
		assert.equal(replayUsage(absent, absent), undefined);
	}
	assert.equal(replayUsage(11, 10), undefined);
	assert.equal(replayUsage(10, '20'), undefined);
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
