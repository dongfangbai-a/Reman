// PDF 阅读器入口：参数校验、组织文字和图片，PDF.js 在子进程中解析。
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveToolPath } from '../../src/tools/paths.ts';
import { fail, readInput } from './lib/common.ts';

const input = await readInput();

try {
	const args = input.arguments as Record<string, unknown>;
	const path = resolveToolPath(input.workingDirectory, requiredString(args['path'], 'path must not be empty'));
	const firstPage = args['first_page'] ?? 1;
	if (typeof firstPage !== 'number' || !Number.isInteger(firstPage) || firstPage < 1) throw new Error('first_page must be a positive integer');
	const lastPage = args['last_page'] ?? firstPage + 4;
	const includeImages = args['include_images'] ?? false;
	if (typeof lastPage !== 'number' || !Number.isInteger(lastPage) || lastPage < firstPage) throw new Error('last_page must be an integer not smaller than first_page');
	if (typeof includeImages !== 'boolean') throw new Error('include_images must be true or false');
	if (lastPage - firstPage + 1 > 5) throw new Error('At most 5 pages can be read per call');
	let stat;
	try {
		stat = statSync(path);
	} catch {
		throw new Error(`File does not exist: ${path}`);
	}
	if (!stat.isFile()) throw new Error(`${path} is not a file`);
	if (stat.size > 50 * 1024 * 1024) throw new Error('PDF too large. The maximum is 50 MB');
	const withImages = await readPages(path, firstPage, lastPage, includeImages, new AbortController().signal);
	const content: { type: 'text'; text: string }[] = [];
	const pages: { page: number; text: string; image?: { imageIndex: number; source: string } }[] = [];
	for (const page of withImages.pages) {
		const image = page.image;
		if (image) pages.push({ page: page.page, text: page.text, image: { imageIndex: pages.filter(item => item.image).length + 1, source: `${path} page ${page.page}` } });
		else pages.push({ page: page.page, text: page.text });
		content.push({ type: 'text', text: `--- page ${page.page}${image ? ` (rendered as image ${pages.filter(item => item.image).length})` : ''} ---\n${page.text || '(no text extracted from this page; it may be a scan or an image, pass include_images: true to see the rendered image)'}` });
	}
	const text = [`${path}: ${withImages.pageCount} pages; reading pages ${withImages.first}–${withImages.last}.`, ...content.map(block => block.text)].join('\n\n')
		+ (withImages.nextPage === null ? '' : `\n\nThere is more content; to continue, pass first_page: ${withImages.nextPage}.`);

	process.stdout.write(JSON.stringify({
		content: [{ type: 'text', text }, ...withImages.images.map(data => ({ type: 'image', data: data.toString('base64'), mimeType: 'image/png' }))],
		structuredContent: { path, pageCount: withImages.pageCount, pages, nextPage: withImages.nextPage },
	}));
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}

interface IPage { readonly page: number; readonly text: string; readonly image?: Buffer }
interface IReadResult { readonly pageCount: number; readonly first: number; readonly last: number; readonly nextPage: number | null; readonly images: readonly Buffer[]; readonly pages: readonly IPage[] }

async function readPages(path: string, firstPage: number, lastPage: number, includeImages: boolean, signal: AbortSignal): Promise<IReadResult> {
	if (signal.aborted) throw new Error('cancelled');
	const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./readChild.ts', import.meta.url)), JSON.stringify({ path, firstPage, lastPage, includeImages })], {
		stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced', windowsHide: true,
	});
	const pages: IPage[] = [];
	const images: Buffer[] = [];
	let pageCount = 0;
	let last = firstPage - 1;
	let stderr = '';
	let failure: string | undefined;
	let done = false;
	const timer = setTimeout(() => stop('Reading took longer than 120 seconds and was stopped'), 120_000);
	const stop = (reason: string) => { failure ??= reason; child.kill(); };
	const onAbort = () => stop('cancelled');
	signal.addEventListener('abort', onAbort, { once: true });
	child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
	await new Promise<void>((resolvePromise, reject) => {
		child.on('message', (message: PdfMessage) => {
			if (message.type === 'page') {
				pages.push({ page: message.pageNumber, text: message.text, ...message.image && { image: Buffer.from(message.image) } });
				if (message.image) images.push(Buffer.from(message.image));
			} else if (message.type === 'done') {
				done = true;
				pageCount = message.pageCount;
				last = message.lastPage;
			} else failure ??= message.message;
		});
		child.on('error', error => stop(`The PDF reader exited abnormally: ${error.message}`));
		child.on('close', () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			if (failure) reject(new Error(failure));
			else if (!done) reject(new Error(`The PDF reader exited abnormally: ${stderr.trim()}`));
			else resolvePromise();
		});
	});
	return { pageCount, first: firstPage, last, nextPage: last < pageCount ? last + 1 : null, images, pages };
}

type PdfMessage = { type: 'page'; pageNumber: number; text: string; image: Uint8Array | null } | { type: 'done'; pageCount: number; lastPage: number } | { type: 'error'; message: string };

function requiredString(value: unknown, reason: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(reason);
	return value;
}
