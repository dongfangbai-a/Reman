import { estimateTokens, fingerprint } from '../runs/tokens.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { imageResourceId, resourceImage, Resources, type IImageStats } from './resources.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const png = (tail: string) => Buffer.concat([PNG, Buffer.from(tail)]);

function directory(t: TestContext): string {
	const path = mkdtempSync(join(tmpdir(), 'resources-'));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

test('资源文件按内容取 8 位的短名：同样的内容只存一份，内容不同名字不同', t => {
	const resources = new Resources(directory(t));
	const id = resources.saveImage(png('一'));
	assert.match(id, /^[A-HJ-NP-Z2-9]{8}\.png$/);
	assert.equal(resources.saveImage(png('一')), id);
	assert.notEqual(resources.saveImage(png('二')), id);
	assert.deepEqual(readFileSync(resources.path(id)!), png('一'));

	const file = resources.saveFile(Buffer.from('报告内容'), '报告.pdf');
	assert.match(file, /^attachments\/[A-HJ-NP-Z2-9]{8}\/报告\.pdf$/);
	// 同样的内容换个文件名，放在同一个目录里。
	const renamed = resources.saveFile(Buffer.from('报告内容'), '副本.pdf');
	assert.equal(renamed.split('/')[1], file.split('/')[1]);
	assert.deepEqual(readFileSync(resources.path(renamed)!), Buffer.from('报告内容'));
});

test('两份不同的内容撞了名时，后存的多取一位，不会混成一个文件；再存时还能找到', t => {
	const learned = new Resources(directory(t));
	const image = learned.saveImage(png('一'));
	const file = learned.saveFile(Buffer.from('报告内容'), '报告.pdf');

	// 在另一个资源目录里，先让别的内容占住这两个名字。
	const root = directory(t);
	const resources = new Resources(root);
	writeFileSync(join(root, image), png('别的'));
	mkdirSync(join(root, 'attachments', file.split('/')[1]!), { recursive: true });
	writeFileSync(join(root, 'attachments', file.split('/')[1]!, '别的.txt'), '别的内容');

	const longer = resources.saveImage(png('一'));
	assert.equal(longer, `${image.slice(0, 8)}${longer.slice(8, 9)}.png`);
	assert.deepEqual(readFileSync(join(root, image)), png('别的'));
	assert.equal(resources.saveImage(png('一')), longer);

	const moved = resources.saveFile(Buffer.from('报告内容'), '报告.pdf');
	assert.match(moved, new RegExp(`^attachments/${file.split('/')[1]}[A-HJ-NP-Z2-9]/报告\\.pdf$`));
	assert.equal(resources.saveFile(Buffer.from('报告内容'), '报告.pdf'), moved);
});

test('预览用的图片占位：按模型能力写成不同占位，不读图片内容', t => {
	const resources = new Resources(directory(t));
	const id = resources.saveImage(png('图'));
	const input = [resourceImage(id)];
	const shown = (items: object[]) => items[0] as Record<string, any>;
	// 视觉模型：写明类型和文件大小（按文件大小算，不按 base64 长度）。
	assert.match(shown(resources.describe(input, true))['image_url'], /^\[Image \| image\/png \| 0\.0 KB\]$/);
	// 三种占位都以「[Image」开头：网页端按这个前缀认（ContextView 的 imageText），改了格式这里先报红。
	for (const vision of [true, undefined] as const) {
		assert.match(String(shown(resources.describe(input, vision))['image_url']), /^\[Image/);
	}
	// 不能看图：和 materialize 同一句说明。
	assert.deepEqual(resources.describe(input, false), [{ type: 'input_text', text: '[Image omitted: the current model does not support images]' }]);
	// 模型未知：只写资源 ID，不替成员猜模型能不能看图。
	assert.equal(shown(resources.describe(input))['image_url'], `[Image | ${id}]`);
	// 文件没了：和 materialize 同一句说明。
	rmSync(resources.path(id)!);
	assert.deepEqual(resources.describe(input, true), [{ type: 'input_text', text: '[Image unavailable: the file could not be read or its format is unsupported]' }]);
	// 已经带着图片内容的（不是资源引用）也不把内容带到页面上。
	const inline = [{ type: 'input_image', image_url: `data:image/png;base64,${'A'.repeat(4096)}`, detail: 'auto' }];
	const inlineShown = shown(resources.describe(inline, true))['image_url'] as string;
	assert.doesNotMatch(inlineShown, /base64/);
	assert.match(inlineShown, /^\[Image \| image\/png \| 3\.0 KB\]$/);
	// 不是资源引用的 input_image：真实请求原样发出去（materialize 也只换资源引用），不能当成「不能看图」。
	const external = [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' }];
	assert.deepEqual(resources.describe(external, false), external);
	assert.deepEqual(resources.describe(external, true), external);
	// 其余内容照原样复制，不改动对象。
	const text = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '嗨' }] }];
	assert.deepEqual(resources.describe(text, true), text);
	assert.deepEqual(text, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '嗨' }] }]);
});

test('不合法的 ID 不给路径', t => {
	const resources = new Resources(directory(t));
	assert.ok(resources.path('K7M2QX9P.png'));
	assert.ok(resources.path('attachments/K7M2QX9P/报告.pdf'));
	assert.equal(imageResourceId(resourceImage('K7M2QX9P.png')), 'K7M2QX9P.png');
	for (const id of ['k7m2qx9p.png', 'K7M2QX9.png', 'K7M2QX0P.png', 'K7M2QX9P', '../K7M2QX9P.png', 'attachments/K7M2QX9P/../x', 'attachments/K7M2QX9P/a\\b', `${'K'.repeat(52)}.png`]) {
		assert.equal(resources.path(id), undefined, id);
	}
	assert.equal(imageResourceId(resourceImage('attachments/K7M2QX9P/报告.pdf')), undefined);
});

test('本地图片按真实尺寸分块；重复出现分别计数，估算副本不改变请求和预览', t => {
	const resources = new Resources(directory(t));
	const bytes = png('样图');
	bytes.writeUInt32BE(65, 16);
	bytes.writeUInt32BE(33, 20);
	const id = resources.saveFile(bytes, 'not-an-image.txt');
	const picture = resourceImage(id);
	const input = [{ type: 'function_call_output', output: [picture, picture], call_id: 'c' }];
	const before = structuredClone(input);
	const estimate = () => resources.describe(input, true, true);
	const proof = fingerprint(estimate());
	assert.equal(estimateTokens(estimate()), 4 + 2 * 6);
	assert.equal(estimateTokens(resources.materialize(input, true)), estimateTokens(estimate()));
	assert.equal(estimateTokens(resources.materialize(input, false)), estimateTokens(resources.describe(input, false, true)));
	assert.doesNotMatch(JSON.stringify(resources.describe(input, true)), /resource:|base64|not-an-image/);
	assert.deepEqual(input, before);
	const path = resources.path(id)!;
	writeFileSync(path, png('替换后的图'));
	assert.notEqual(fingerprint(estimate()), proof);
	assert.equal(estimateTokens(estimate()), 6);
	rmSync(path);
	assert.equal(estimateTokens(estimate()), estimateTokens(resources.materialize(input, true)));
	assert.throws(() => resources.materialize(input, true, undefined, true), /图片资源/);
	writeFileSync(path, bytes);
	assert.equal(estimateTokens(estimate()), 16);
});

test('未知尺寸保留兜底，WebP、GIF 和带长元数据的 JPEG 与内联图一致', t => {
	const resources = new Resources(directory(t));
	const jpeg = Buffer.concat([Buffer.from('ffd8ffe10022', 'hex'), Buffer.alloc(32), Buffer.from('ffc00008080021004100', 'hex')]);
	const webp = Buffer.from('524946461600000057454250565038580a00000000000000400000200000', 'hex');
	const bad = png('损坏');
	bad.writeUInt32BE(0, 16);
	for (const [data, tokens] of [[jpeg, 6], [webp, 6], [Buffer.from('47494638396141002100', 'hex'), 6], [bad, 1944], [PNG.subarray(0, 16), 1944]] as const) {
		const input = [resourceImage(resources.saveImage(data))];
		assert.equal(estimateTokens(resources.describe(input, true, true)), tokens);
		assert.equal(estimateTokens(resources.materialize(input, true)), tokens);
	}
});

test('一次物化同图只取一次，出现几次就记录几次；下一次不沿用图片数据', t => {
	const resources = new Resources(directory(t));
	const id = resources.saveImage(PNG);
	const path = resources.path(id)!;
	const image = resourceImage(id);
	const input = [image, image];
	const metadata = new Map();
	resources.describe(input, true, true, metadata);
	const lookups = t.mock.method(resources, 'path');
	const stats: IImageStats = { count: 0, base64Bytes: 0 };
	const result = resources.materialize(input, true, stats, false, metadata);
	assert.equal(lookups.mock.callCount(), 1);
	assert.deepEqual(stats, { count: 2, base64Bytes: 2 * PNG.toString('base64').length });
	rmSync(path);
	assert.equal(JSON.stringify(result).split(PNG.toString('base64')).length, 3);
	assert.match(JSON.stringify(resources.materialize(input, true, stats, false, metadata)), /Image unavailable/);
	assert.deepEqual(stats.changed, new Set([id]));
	assert.throws(() => resources.materialize(input, true, undefined, true), /图片资源/);
});
