import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mimeType } from '../../../src/common/mime.ts';
import { officeError, officeFormat, officeImages, officeLoadOptions, officeSizeError, readOfficeFile } from './office.ts';

const MiB = 1024 * 1024;
const url = '/v1/files/content?path=book.xlsx';
const signal = new AbortController().signal;

test('Office 只接管运行时识别的三种格式，不把压缩包、旧版、带宏文件和 CSV 当工作簿', () => {
	for (const suffix of ['docx', 'xlsx', 'pptx']) assert.equal(officeFormat(mimeType(`报告.${suffix.toUpperCase()}`)), suffix);
	for (const suffix of ['zip', 'doc', 'xls', 'ppt', 'xlsm', 'pptm', 'docm', 'csv', 'pdf']) assert.equal(officeFormat(mimeType(`文件.${suffix}`)), undefined);
	assert.equal(officeFormat('application/octet-stream'), undefined);
});

test('工作簿 10、文档 20、演示 50 MiB，含等号；缺失或无效大小、空文件、超一字节均不请求正文', async t => {
	const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('不应请求文件'); });
	for (const [format, max] of [['xlsx', 10], ['docx', 20], ['pptx', 50]] as const) {
		assert.equal(officeSizeError(format, max * MiB), undefined);
		assert.equal(officeSizeError(format, 1), undefined);
		assert.match(officeSizeError(format, max * MiB + 1)!, new RegExp(`${max} MiB`));
		assert.ok(officeSizeError(format, undefined));
		for (const size of [NaN, Infinity, -1, 1.5, 0, max * MiB + 1, 300 * MiB]) {
			await assert.rejects(readOfficeFile(url, format, size, signal), /文件大小|文件为空|上限/);
		}
	}
	await assert.rejects(readOfficeFile(url, 'xlsx', 3, AbortSignal.abort()), { name: 'AbortError' });
	assert.equal(fetch.mock.callCount(), 0);
});

test('Office 限定 Range 为刚检查的大小，正常响应分块写入，不复用旧缓存', async t => {
	const fetch = t.mock.method(globalThis, 'fetch', () => new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2]));
			controller.enqueue(new Uint8Array([3]));
			controller.close();
		},
	}), { status: 206, headers: { 'Content-Length': '3', 'Content-Range': 'bytes 0-2/3' } }));
	const bytes = await readOfficeFile(url, 'xlsx', 3, signal);
	assert.deepEqual([...new Uint8Array(bytes)], [1, 2, 3]);
	assert.deepEqual(fetch.mock.calls[0]!.arguments, [url, { headers: { Range: 'bytes=0-2' }, cache: 'no-store', signal }]);
});

test('信息查询后被换成大文件、总长不明、范围不完整或状态异常：未读正文便取消', async t => {
	let cancelled = 0;
	let reads = 0;
	let init: ResponseInit = {};
	t.mock.method(globalThis, 'fetch', () => new Response(new ReadableStream({
		pull(controller) { reads++; controller.close(); },
		cancel() { cancelled++; },
	}, { highWaterMark: 0 }), init));
	for (const range of ['bytes 0-2/314572800', 'bytes 0-2/*', 'bytes 1-2/3', 'bytes 0-1/2', '']) {
		init = { status: 206, headers: { 'Content-Range': range } };
		await assert.rejects(readOfficeFile(url, 'xlsx', 3, signal), /文件大小已变化/);
	}
	init = { status: 200, headers: { 'Content-Length': '314572800' } };
	await assert.rejects(readOfficeFile(url, 'xlsx', 3, signal), /文件大小已变化/);
	init = { status: 403 };
	await assert.rejects(readOfficeFile(url, 'xlsx', 3, signal), /文件读取失败/);
	assert.equal(reads, 0);
	assert.equal(cancelled, 7);
});

test('代理忽略 Range 和长度时也只接受完整文件：超出一字节取消流，短读拒绝', async t => {
	let cancelled = false;
	let chunks = 0;
	const fake = t.mock.method(globalThis, 'fetch', () => new Response(new ReadableStream({
		pull(controller) { chunks++; controller.enqueue(new Uint8Array(2)); },
		cancel() { cancelled = true; },
	}, { highWaterMark: 0 })));
	await assert.rejects(readOfficeFile(url, 'xlsx', 3, signal), /文件大小已变化/);
	assert.equal(chunks, 2);
	assert.ok(cancelled);
	fake.mock.mockImplementation(() => new Response(new Uint8Array(2)));
	await assert.rejects(readOfficeFile(url, 'xlsx', 3, signal), /文件大小已变化/);
	assert.equal((await readOfficeFile(url, 'xlsx', 2, signal)).byteLength, 2);
});

test('独立限制包展开、图片解码、工作表行数和单元格数，解析交给可取消的 Worker', () => {
	for (const format of ['xlsx', 'docx', 'pptx'] as const) {
		const options = officeLoadOptions(format, signal);
		assert.equal(options.signal, signal);
		assert.equal(options.mode, 'worker');
		assert.deepEqual(options.resourceLimits, { maxArchiveEntryBytes: 32 * MiB, maxTotalInflatedBytes: (format === 'pptx' ? 96 : 64) * MiB, maxArchiveEntries: 2048 });
		if (format === 'xlsx') {
			assert.equal(options.xlsxWorksheetLimits?.maxRows, 50_000);
			assert.equal(options.xlsxWorksheetLimits?.maxCells, 150_000);
		} else assert.equal(options.xlsxWorksheetLimits, undefined);
	}
	assert.equal(officeImages.decodedByteBudget, 48 * MiB);
});

test('分开提示展开超限、损坏和加密，解析器和网络原始报错不直接展示', () => {
	for (const code of ['ooxml-resource-limit', 'ooxml-decoded-image-limit']) assert.match(officeError({ code }), /停止预览/);
	assert.match(officeError({ code: 'ooxml-resource-limit', details: { violation: { metric: 'rows' } } }), /50,000 行/);
	assert.match(officeError({ code: 'ooxml-resource-limit', details: { violation: { metric: 'cells' } } }), /150,000 个单元格/);
	assert.match(officeError({ code: 'encrypted' }), /加密/);
	assert.match(officeError({ code: 'not-ooxml' }), /损坏/);
	assert.doesNotMatch(officeError(new Error('文档内的文字')), /文档内的文字/);
	assert.doesNotThrow(() => officeError(null));
});
