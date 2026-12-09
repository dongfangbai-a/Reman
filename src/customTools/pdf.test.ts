import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PDFArray, PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { addAi, temporaryDirectory } from '../testing.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { Workspaces } from '../members/workspaces.ts';

async function samplePdf(pageCount = 3): Promise<Uint8Array> {
	const document = await PDFDocument.create();
	for (let page = 1; page <= pageCount; page++) {
		const pdfPage = document.addPage([300, 400]);
		pdfPage.drawText(`Page ${page}`, { x: 20, y: 350, size: 18, font: await document.embedFont(StandardFonts.Helvetica) });
	}
	return await document.save();
}

function pageContent(document: PDFDocument, index: number): string {
	const contents = document.getPage(index).node.Contents();
	const objects = contents instanceof PDFArray ? contents.asArray() : [contents];
	return objects.map(object => {
		const stream = document.context.lookup(object);
		if (!(stream instanceof PDFRawStream)) throw new Error('页面内容不是原始流');
		return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
	}).join('\n');
}

function contextFor(_runtime: Runtime, memberId: string, workspace: string) {
	return { memberId, workingDirectory: workspace, signal: new AbortController().signal };
}

test('custom:pdf：read_pdf 保留分页文字和图片；pdf_edit 合并、拆分和覆盖保护', async t => {
	const data = temporaryDirectory(t);
	mkdirSync(join(data, 'custom-tools'), { recursive: true });
	mkdirSync(join(data, 'builtin'), { recursive: true });
	writeFileSync(join(data, 'prompt.json'), '{"language":"zh"}\n');
	const runtime = new Runtime(':memory:', { dataDirectory: data, ...runtimeDirectories(data), portableGitDirectory: null, builtinCustomToolsDirectory: join(process.cwd(), 'custom-tools'), customToolsDirectory: join(data, 'custom-tools') });
	const member = addAi(runtime, '沈安', { tools: ['custom:pdf'] });
	const workspace = new Workspaces(runtime.members).directory(member.memberId);
	const input = join(workspace, 'input.pdf');
	const output = join(workspace, 'merged.pdf');
	writeFileSync(input, Buffer.from(await samplePdf()));
	const context = contextFor(runtime, member.memberId, workspace);
	const read = await runtime.tools.runWithValue(runtime.tools.get('read_pdf')!, context, { path: 'input.pdf', first_page: 2, last_page: 2, include_images: true });
	assert.equal(read.result.isError, false, read.result.output);
	assert.match(read.result.output, /Page 2/);
	assert.equal(read.result.images?.length, 1);
	const value = read.value as { pageCount: number; nextPage: number | null; pages: { page: number; image?: { image_url: string } }[] };
	assert.equal(value.pageCount, 3);
	const badPage = await runtime.tools.call(context, 'read_pdf', JSON.stringify({ path: 'input.pdf', first_page: '2' }));
	assert.equal(badPage.isError, true);
	assert.match(badPage.output, /first_page (必须是正整数|must be a positive integer)/);
	assert.equal(value.nextPage, 3);
	assert.match(value.pages[0]!.image!.image_url, /^resource:/);
	const merged = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'merge', input_paths: ['input.pdf', 'input.pdf'], output_path: 'merged.pdf' }));
	assert.equal(merged.isError, false, merged.output);
	assert.equal((await PDFDocument.load(readFileSync(output))).getPageCount(), 6);
	const duplicate = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'merge', input_paths: ['input.pdf', 'input.pdf'], output_path: 'merged.pdf' }));
	assert.equal(duplicate.isError, true, duplicate.output);
	assert.match(duplicate.output, /输出已存在/);
	const split = join(workspace, 'pages');
	const splitResult = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'split', input_paths: ['input.pdf'], output_path: 'pages' }));
	assert.equal(splitResult.isError, false, splitResult.output);
	assert.equal((splitResult.output.match(/\.pdf/g) ?? []).length, 3);
	const rotated = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'rotate', input_paths: ['input.pdf'], output_path: 'rotated.pdf', options: { degrees: 90 } }));
	assert.equal(rotated.isError, false, rotated.output);
	assert.equal((await PDFDocument.load(readFileSync(join(workspace, 'rotated.pdf')))).getPage(0).getRotation().angle, 90);
	await runtime.close();
});

test('custom:pdf：stamp_image 按图片比例设置高度', async t => {
	const data = temporaryDirectory(t);
	mkdirSync(join(data, 'custom-tools'), { recursive: true });
	mkdirSync(join(data, 'builtin'), { recursive: true });
	writeFileSync(join(data, 'prompt.json'), '{"language":"zh"}\n');
	const runtime = new Runtime(':memory:', { dataDirectory: data, ...runtimeDirectories(data), portableGitDirectory: null, builtinCustomToolsDirectory: join(process.cwd(), 'custom-tools'), customToolsDirectory: join(data, 'custom-tools') });
	const member = addAi(runtime, '沈安', { tools: ['custom:pdf'] });
	const workspace = new Workspaces(runtime.members).directory(member.memberId);
	try {
		const canvas = createCanvas(240, 324);
		const context2d = canvas.getContext('2d');
		context2d.fillStyle = '#ffffff';
		context2d.fillRect(0, 0, canvas.width, canvas.height);
		writeFileSync(join(workspace, 'stamp.png'), Buffer.from(await canvas.encode('png')));
		writeFileSync(join(workspace, 'input.pdf'), Buffer.from(await samplePdf(1)));
		const result = await runtime.tools.call(contextFor(runtime, member.memberId, workspace), 'pdf_edit', JSON.stringify({
			operation: 'stamp_image', input_paths: ['input.pdf'], output_path: 'stamped.pdf', options: { imagePath: 'stamp.png', width: 120 },
		}));
		assert.equal(result.isError, false, result.output);
		const output = await PDFDocument.load(readFileSync(join(workspace, 'stamped.pdf')));
		assert.match(pageContent(output, 0), /120 0 0 162 0 0 cm/);
	} finally { await runtime.close(); }
});

test('custom:pdf：中文字体从系统字体目录查找', { skip: process.platform !== 'win32' || !existsSync(join(process.env['WINDIR'] ?? 'C:\\Windows', 'Fonts', 'simhei.ttf')) }, async t => {
	const data = temporaryDirectory(t);
	mkdirSync(join(data, 'custom-tools'), { recursive: true });
	writeFileSync(join(data, 'prompt.json'), '{"language":"zh"}\n');
	const runtime = new Runtime(':memory:', { dataDirectory: data, ...runtimeDirectories(data), portableGitDirectory: null, builtinCustomToolsDirectory: join(process.cwd(), 'custom-tools'), customToolsDirectory: join(data, 'custom-tools') });
	const member = addAi(runtime, '沈安', { tools: ['custom:pdf'] });
	const workspace = new Workspaces(runtime.members).directory(member.memberId);
	try {
		writeFileSync(join(workspace, 'input.pdf'), Buffer.from(await samplePdf(1)));
		const result = await runtime.tools.call(contextFor(runtime, member.memberId, workspace), 'pdf_edit', JSON.stringify({
			operation: 'watermark', input_paths: ['input.pdf'], output_path: 'watermarked.pdf', options: { text: '中文水印' },
		}));
		assert.equal(result.isError, false, result.output);
		const output = await PDFDocument.load(readFileSync(join(workspace, 'watermarked.pdf')));
		assert.equal(output.getPageCount(), 1);
	} finally { await runtime.close(); }
});

test('custom:pdf：extract 合成一个 PDF，并拒绝含 JavaScript 的输入', async t => {
	const data = temporaryDirectory(t);
	mkdirSync(join(data, 'custom-tools'), { recursive: true });
	writeFileSync(join(data, 'prompt.json'), '{"language":"zh"}\n');
	const runtime = new Runtime(':memory:', { dataDirectory: data, ...runtimeDirectories(data), portableGitDirectory: null, builtinCustomToolsDirectory: join(process.cwd(), 'custom-tools'), customToolsDirectory: join(data, 'custom-tools') });
	const member = addAi(runtime, '沈安', { tools: ['custom:pdf'] });
	const workspace = new Workspaces(runtime.members).directory(member.memberId);
	const context = contextFor(runtime, member.memberId, workspace);
	try {
		writeFileSync(join(workspace, 'in.pdf'), Buffer.from(await samplePdf(4)));
		const result = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'extract', input_paths: ['in.pdf'], output_path: 'out.pdf', options: { pages: '1,3-4' } }));
		assert.equal(result.isError, false, result.output);
		assert.equal((await PDFDocument.load(readFileSync(join(workspace, 'out.pdf')))).getPageCount(), 3);
		const active = await PDFDocument.create();
		active.addPage();
		active.catalog.set(PDFName.of('OpenAction'), active.context.obj({ S: PDFName.of('JavaScript'), JS: active.context.obj('app.alert(1)') }));
		writeFileSync(join(workspace, 'active.pdf'), await active.save());
		const blocked = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'rotate', input_paths: ['active.pdf'], output_path: 'bad.pdf', options: { degrees: 90, pages: '1' } }));
		assert.equal(blocked.isError, true, blocked.output);
		assert.match(blocked.output, /JavaScript/u);
	} finally { await runtime.close(); }
});

test('custom:pdf：list_fields 返回字段名和可选项；fill_form 支持多选数组', async t => {
	const data = temporaryDirectory(t);
	mkdirSync(join(data, 'custom-tools'), { recursive: true });
	writeFileSync(join(data, 'prompt.json'), '{"language":"zh"}\n');
	const runtime = new Runtime(':memory:', { dataDirectory: data, ...runtimeDirectories(data), portableGitDirectory: null, builtinCustomToolsDirectory: join(process.cwd(), 'custom-tools'), customToolsDirectory: join(data, 'custom-tools') });
	const member = addAi(runtime, '沈安', { tools: ['custom:pdf'] });
	const workspace = new Workspaces(runtime.members).directory(member.memberId);
	const formPdf = await PDFDocument.create();
	const page = formPdf.addPage([300, 400]);
	const form = formPdf.getForm();
	const name = form.createTextField('name');
	name.setText('Alice');
	name.addToPage(page, { x: 20, y: 300, width: 200, height: 20 });
	const agree = form.createCheckBox('agree');
	agree.addToPage(page, { x: 20, y: 270, width: 20, height: 20 });
	const tags = form.createOptionList('tags');
	tags.addOptions(['one', 'two']);
	tags.addToPage(page, { x: 20, y: 220, width: 200, height: 40 });
	const degree = form.createDropdown('degree');
	degree.addOptions(['Bachelor', 'Master', 'PhD']);
	degree.addToPage(page, { x: 20, y: 180, width: 200, height: 20 });
	const gender = form.createRadioGroup('gender');
	gender.addOptionToPage('Male', page, { x: 20, y: 150, width: 20, height: 20 });
	gender.addOptionToPage('Female', page, { x: 60, y: 150, width: 20, height: 20 });
	writeFileSync(join(workspace, 'form.pdf'), await formPdf.save());
	const context = { memberId: member.memberId, workingDirectory: workspace, signal: new AbortController().signal };
	const listed = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'list_fields', input_paths: ['form.pdf'] }));
	assert.equal(listed.isError, false, listed.output);
	assert.match(listed.output, /name（text/);
	assert.match(listed.output, /tags（option_list.*可选项：one、two/);
	assert.match(listed.output, /degree（dropdown.*可选项：Bachelor、Master、PhD/);
	assert.match(listed.output, /gender（radio.*可选项：Male、Female/);
	assert.match(listed.output, /当前值："Alice"/);
	const filled = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({
		operation: 'fill_form', input_paths: ['form.pdf'], output_path: 'filled.pdf', options: { fields: { name: 'Bob', agree: true, tags: ['two'], degree: 'Master', gender: 'Female' } },
	}));
	assert.equal(filled.isError, false, filled.output);
	const loaded = await PDFDocument.load(readFileSync(join(workspace, 'filled.pdf')));
	assert.equal(loaded.getForm().getTextField('name').getText(), 'Bob');
	assert.equal(loaded.getForm().getCheckBox('agree').isChecked(), true);
	assert.deepEqual(loaded.getForm().getOptionList('tags').getSelected(), ['two']);
	assert.deepEqual(loaded.getForm().getDropdown('degree').getSelected(), ['Master']);
	assert.equal(loaded.getForm().getRadioGroup('gender').getSelected(), 'Female');
	for (const [name, fields, outputName] of [
		['degree', { degree: 'Doctor' }, 'bad-dropdown.pdf'],
		['tags', { tags: ['two', 'four'] }, 'bad-list.pdf'],
		['gender', { gender: 'Other' }, 'bad-radio.pdf'],
	] as const) {
		const invalid = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'fill_form', input_paths: ['form.pdf'], output_path: outputName, options: { fields } }));
		assert.equal(invalid.isError, true, invalid.output);
		assert.match(invalid.output, new RegExp(`字段 ${name} 的值不在可选项中`));
	}
	await runtime.close();
});

test('custom:pdf：pdf_edit 的参数 schema 写明含义，fields 支持多选数组', () => {
	const definition = JSON.parse(readFileSync(join(process.cwd(), 'custom-tools', 'pdf', 'tool.json'), 'utf8')) as { tools: { name: string; parameters: { properties: Record<string, { description?: string; properties?: Record<string, { description?: string; additionalProperties?: { type?: unknown } }> }> } }[] };
	const edit = definition.tools.find(tool => tool.name === 'pdf_edit');
	assert.ok(edit);
	for (const [name, property] of Object.entries(edit.parameters.properties)) assert.equal(typeof property.description, 'string', `缺少参数说明：${name}`);
	const options = edit.parameters.properties['options']?.properties ?? {};
	for (const [name, property] of Object.entries(options)) assert.equal(typeof property.description, 'string', `缺少选项说明：${name}`);
	assert.deepEqual(options['fields']?.additionalProperties?.type, ['string', 'boolean', 'array']);
});

test('custom:pdf：pdf_edit 拒绝相同输入输出，普通读取不审批、外部写入审批', async t => {
	const data = temporaryDirectory(t);
	mkdirSync(join(data, 'custom-tools'), { recursive: true });
	mkdirSync(join(data, 'builtin'), { recursive: true });
	writeFileSync(join(data, 'prompt.json'), '{"language":"zh"}\n');
	const runtime = new Runtime(':memory:', { dataDirectory: data, ...runtimeDirectories(data), portableGitDirectory: null, builtinCustomToolsDirectory: join(process.cwd(), 'custom-tools'), customToolsDirectory: join(data, 'custom-tools') });
	const member = addAi(runtime, '沈安', { tools: ['custom:pdf'] });
	const workspace = new Workspaces(runtime.members).directory(member.memberId);
	writeFileSync(join(workspace, 'input.pdf'), Buffer.from(await samplePdf(1)));
	const outside = join(temporaryDirectory(t), 'out.pdf');
	const context = { memberId: member.memberId, workingDirectory: workspace, signal: new AbortController().signal };
	const edit = runtime.tools.get('pdf_edit')!;
	assert.deepEqual(await edit.needsApproval!(context, { input_paths: [outside], output_path: 'out.pdf' }), undefined);
	assert.deepEqual(await edit.needsApproval!(context, { input_paths: ['input.pdf'], output_path: outside }), [`工作目录以外：${outside}`]);
	const result = await runtime.tools.call(context, 'pdf_edit', JSON.stringify({ operation: 'rotate', input_paths: ['input.pdf'], output_path: 'input.pdf', options: { degrees: 90 } }));
	assert.equal(result.isError, true);
	assert.match(result.output, /不得与输入相同/);
	await runtime.close();
});
