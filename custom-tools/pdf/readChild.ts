// 在子进程中读取和渲染 PDF，避免损坏或恶意 PDF 卡住工具进程。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promptText, readPromptLanguage, setPromptLanguage } from '../../src/prompts/index.ts';

setPromptLanguage(readPromptLanguage(undefined).language);
const t = promptText().tools.readPdf;
interface IRequest { readonly path: string; readonly firstPage: number; readonly lastPage: number; readonly includeImages: boolean }
type Message = { type: 'page'; pageNumber: number; text: string; image: Uint8Array | null } | { type: 'done'; pageCount: number; lastPage: number } | { type: 'error'; message: string };

async function main(): Promise<void> {
	const request = JSON.parse(process.argv[2] ?? '{}') as IRequest;
	const bytes = readFileSync(request.path);
	if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error(t.errorNotPdf);
	const require = createRequire(import.meta.url);
	const modulePath = require.resolve('pdfjs-dist/legacy/build/pdf.mjs');
	const root = join(dirname(modulePath), '..', '..');
	const pdfjs = await import(pathToFileURL(modulePath).href) as {
		GlobalWorkerOptions: { workerSrc: string };
		getDocument(input: Record<string, unknown>): { promise: Promise<IDocument>; destroy(): Promise<void> };
	};
	pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(join(root, 'legacy', 'build', 'pdf.worker.mjs')).href;
	const directoryUrl = (name: string) => pathToFileURL(join(root, name) + sep).href;
	const loading = pdfjs.getDocument({
		data: new Uint8Array(bytes), standardFontDataUrl: directoryUrl('standard_fonts'), cMapUrl: directoryUrl('cmaps'), cMapPacked: true,
		wasmUrl: directoryUrl('wasm'), iccUrl: directoryUrl('iccs'), isEvalSupported: false,
	});
	let document: IDocument;
	try {
		document = await loading.promise;
	} catch (error) {
		throw new Error((error as { name?: string }).name === 'PasswordException' ? t.errorEncrypted : t.errorCorrupt);
	}
	try {
		if (request.firstPage > document.numPages) throw new Error(t.errorPageRange(document.numPages));
		const lastPage = Math.min(request.lastPage, document.numPages);
		const canvas = request.includeImages ? await import('@napi-rs/canvas') : undefined;
		for (let pageNumber = request.firstPage; pageNumber <= lastPage; pageNumber++) {
			const page = await document.getPage(pageNumber);
			try {
				const text = pageText(await page.getTextContent());
				const image = canvas ? await render(page, canvas) : null;
				await send({ type: 'page', pageNumber, text, image });
			} finally {
				page.cleanup();
			}
		}
		await send({ type: 'done', pageCount: document.numPages, lastPage });
	} finally {
		await loading.destroy();
	}
}

interface IDocument { readonly numPages: number; getPage(pageNumber: number): Promise<IPage> }
interface IPage {
	getViewport(input: { scale: number }): { width: number; height: number };
	getTextContent(): Promise<{ items: readonly unknown[] }>;
	render(input: Record<string, unknown>): { promise: Promise<void> };
	cleanup(): void;
}

function pageText(content: { items: readonly unknown[] }): string {
	const items = content.items.flatMap(item => {
		const { str, hasEOL } = item as { str?: unknown; hasEOL?: unknown };
		return typeof str === 'string' ? [{ str: str.replace(/\r\n?/g, '\n'), hasEOL: hasEOL === true }] : [];
	});
	// 预先记下后面第一个非空片段，避免每项都重新扫一遍。
	const nextStrings: (string | undefined)[] = new Array(items.length);
	let nextString: string | undefined;
	for (let index = items.length - 1; index >= 0; index--) {
		nextStrings[index] = nextString;
		if (items[index]!.str.length > 0) nextString = items[index]!.str;
	}
	const chunks: string[] = [];
	items.forEach((item, index) => {
		chunks.push(item.str);
		if (item.hasEOL) return void chunks.push('\n');
		const next = nextStrings[index];
		if (item.str && next && !/\s$/u.test(item.str) && !/^\s/u.test(next)) chunks.push(' ');
	});
	return chunks.join('').split('\n').map(line => line.trimEnd()).join('\n').trim();
}

async function render(page: IPage, canvasModule: typeof import('@napi-rs/canvas')): Promise<Uint8Array> {
	const base = page.getViewport({ scale: 1 });
	const viewport = page.getViewport({ scale: Math.min(2, 2048 / Math.max(base.width, base.height)) });
	const canvas = canvasModule.createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
	const context = canvas.getContext('2d');
	context.fillStyle = '#ffffff';
	context.fillRect(0, 0, canvas.width, canvas.height);
	await page.render({ canvasContext: context, canvas, viewport, background: '#ffffff' }).promise;
	return new Uint8Array(await canvas.encode('png'));
}

function send(message: Message): Promise<void> {
	return new Promise((resolvePromise, reject) => process.send!(message, undefined, undefined, error => error ? reject(error) : resolvePromise()));
}

main().catch(async error => {
	await send({ type: 'error', message: t.errorRead(error instanceof Error ? error.message : String(error)) }).catch(() => undefined);
}).finally(() => { try { process.disconnect(); } catch { /* 父进程已经退出 */ } });
