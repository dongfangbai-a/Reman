// PDF 阅读器入口：参数校验、组织文字和图片，PDF.js 在子进程中解析。
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promptLanguage, promptText } from '../../src/prompts/index.ts';
import { resolveToolPath } from '../../src/tools/paths.ts';
import { fail, readInput } from './lib/common.ts';

const t = promptText().tools.readPdf;
const input = await readInput();

try {
	const args = input.arguments as Record<string, unknown>;
	const path = resolveToolPath(input.workingDirectory, requiredString(args['path'], t.errorPathEmpty));
	const firstPage = args['first_page'] ?? 1;
	if (typeof firstPage !== 'number' || !Number.isInteger(firstPage) || firstPage < 1) throw new Error(t.errorFirstPage);
	const lastPage = args['last_page'] ?? firstPage + 4;
	const includeImages = args['include_images'] ?? false;
	if (typeof lastPage !== 'number' || !Number.isInteger(lastPage) || lastPage < firstPage) throw new Error(t.errorLastPage);
	if (typeof includeImages !== 'boolean') throw new Error(t.errorIncludeImages);
	if (lastPage - firstPage + 1 > 5) throw new Error(t.errorTooMany(5));
	let stat;
	try {
		stat = statSync(path);
	} catch {
		throw new Error(t.errorMissing(path));
	}
	if (!stat.isFile()) throw new Error(t.errorNotFile(path));
	if (stat.size > 50 * 1024 * 1024) throw new Error(t.errorTooLarge(50));
	const withImages = await readPages(path, firstPage, lastPage, includeImages, new AbortController().signal);
	const content: { type: 'text'; text: string }[] = [];
	const pages: { page: number; text: string; image?: { imageIndex: number; source: string } }[] = [];
	for (const page of withImages.pages) {
		const image = page.image;
		if (image) pages.push({ page: page.page, text: page.text, image: { imageIndex: pages.filter(item => item.image).length + 1, source: t.label(path, page.page) } });
		else pages.push({ page: page.page, text: page.text });
		content.push({ type: 'text', text: `${t.pageHeader(page.page, image ? pages.filter(item => item.image).length : undefined)}\n${page.text || t.noText}` });
	}
	const text = [t.header(path, withImages.pageCount, withImages.first, withImages.last), ...content.map(block => block.text)].join('\n\n')
		+ (withImages.nextPage === null ? '' : t.nextPage(withImages.nextPage));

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
	if (signal.aborted) throw new Error(t.cancelled);
	const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./readChild.ts', import.meta.url)), JSON.stringify({ path, firstPage, lastPage, includeImages })], {
		stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced', env: { ...process.env, REMAN_PROMPT_LANG: promptLanguage() }, windowsHide: true,
	});
	const pages: IPage[] = [];
	const images: Buffer[] = [];
	let pageCount = 0;
	let last = firstPage - 1;
	let stderr = '';
	let failure: string | undefined;
	let done = false;
	const timer = setTimeout(() => stop(t.errorTimeout(120)), 120_000);
	const stop = (reason: string) => { failure ??= reason; child.kill(); };
	const onAbort = () => stop(t.cancelled);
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
		child.on('error', error => stop(t.errorProcess(error.message)));
		child.on('close', () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			if (failure) reject(new Error(failure));
			else if (!done) reject(new Error(t.errorProcess(stderr.trim())));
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
