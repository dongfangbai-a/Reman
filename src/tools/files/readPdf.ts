import { fork } from 'node:child_process';
import { statSync, type Stats } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { invalid } from '../../common/errors.ts';
import { promptLanguage, promptText } from '../../prompts/index.ts';
import type { IInputImage, IToolImage, Resources } from '../../resources/resources.ts';
import { resolveToolPath } from '../paths.ts';
import type { DataProtection } from '../protection.ts';
import type { ITool, IToolText } from '../tools.ts';
import type { IPdfRequest, PdfMessage } from './readPdfChild.ts';

const CHILD_PATH = fileURLToPath(new URL('./readPdfChild.ts', import.meta.url));
const MAX_PAGES = 5;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 2 * 60 * 1000;
/** 一次返回的文字最多多少字，超出的截掉并说明。 */
const MAX_TEXT_CHARS = 25_000;

/** 读到的几页：nextPage 是还没读的下一页，读完了是 null。 */
export interface IPdfResult {
	readonly path: string;
	readonly pageCount: number;
	readonly pages: readonly { readonly page: number; readonly text: string; readonly image?: IToolImage }[];
	readonly nextPage: number | null;
}

/** 读本地 PDF 的文字，需要时带上页面渲染图。 */
export function createReadPdfTool(resources: Resources, protection: DataProtection): ITool<IPdfResult> {
	return {
		name: 'read_pdf',
		label: '读取 PDF',
		progressive: true,
		description: [promptText().tools.readPdf.description(MAX_PAGES), promptText().tools.readPdf.caveat].join('\n'),
		parameters: {
			type: 'object',
			properties: {
				path: { type: 'string', description: promptText().tools.readPdf.path },
				first_page: { type: 'integer', minimum: 1, description: promptText().tools.readPdf.firstPage },
				last_page: { type: 'integer', minimum: 1, description: promptText().tools.readPdf.lastPage(MAX_PAGES) },
				include_images: { type: 'boolean', description: promptText().tools.readPdf.includeImages },
			},
			required: ['path'],
			additionalProperties: false,
		},
		returns: '{ path: string; pageCount: number; pages: { page: number; text: string; image?: InputImage }[]; nextPage: number | null }',
		defaultPolicy: 'allow',
		protectedReasons: (context, args) => protection.readReasons([pdfPath(context.workingDirectory, args['path'])]),
		async execute(context, args) {
			const absolute = pdfPath(context.workingDirectory, args['path']);
			const firstPage = args['first_page'] ?? 1;
			if (typeof firstPage !== 'number' || !Number.isInteger(firstPage) || firstPage < 1) throw invalid(promptText().tools.readPdf.errorFirstPage);
			const lastPage = args['last_page'] ?? firstPage + MAX_PAGES - 1;
			if (typeof lastPage !== 'number' || !Number.isInteger(lastPage) || lastPage < firstPage) throw invalid(promptText().tools.readPdf.errorLastPage);
			if (lastPage - firstPage + 1 > MAX_PAGES) throw invalid(promptText().tools.readPdf.errorTooMany(MAX_PAGES));
			const includeImages = args['include_images'] ?? false;
			if (typeof includeImages !== 'boolean') throw invalid(promptText().tools.readPdf.errorIncludeImages);
			let stat: Stats;
			try {
				stat = statSync(absolute);
			} catch {
				throw invalid(promptText().tools.readPdf.errorMissing(absolute));
			}
			if (!stat.isFile()) throw invalid(promptText().tools.readPdf.errorNotFile(absolute));
			if (stat.size > MAX_FILE_BYTES) throw invalid(promptText().tools.readPdf.errorTooLarge(MAX_FILE_BYTES / 1024 / 1024));
			const messages = await runChild({ path: absolute, firstPage, lastPage, includeImages }, context.signal);
			return toResult(absolute, messages, resources);
		},
		format: formatResult,
	};
}

/** PDF 的绝对路径，相对路径从工作目录算起。 */
function pdfPath(workingDirectory: string, path: unknown): string {
	if (typeof path !== 'string' || !path.trim()) throw invalid(promptText().tools.readPdf.errorPathEmpty);
	return resolveToolPath(workingDirectory, path);
}

/** 在子进程里读 PDF，收齐它发回的消息。超时或取消时结束子进程。 */
function runChild(request: IPdfRequest, signal: AbortSignal): Promise<PdfMessage[]> {
	signal.throwIfAborted();
	return new Promise((resolvePromise, reject) => {
		// 子进程是新进程：语言用环境变量传下去（父进程可能读的是 prompt.json，子进程看不到）。
		const child = fork(CHILD_PATH, [JSON.stringify(request)], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, REMAN_PROMPT_LANG: promptLanguage() } });
		const messages: PdfMessage[] = [];
		let stderr = '';
		let failure: Error | undefined;
		const stop = (error: Error) => {
			failure ??= error;
			child.kill();
		};
		const timer = setTimeout(() => stop(invalid(promptText().tools.readPdf.errorTimeout(TIMEOUT_MS / 1000))), TIMEOUT_MS);
		const onAbort = () => stop(signal.reason instanceof Error ? signal.reason : new Error('已取消'));
		signal.addEventListener('abort', onAbort, { once: true });
		child.stderr?.on('data', (chunk: Buffer) => stderr = (stderr + chunk.toString()).slice(-2000));
		child.on('message', message => messages.push(message as PdfMessage));
		child.on('error', error => stop(error));
		child.on('exit', () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			if (failure) return reject(failure);
			const error = messages.find(message => message.type === 'error');
			if (error) return reject(invalid(error.message));
			if (!messages.some(message => message.type === 'done')) return reject(new Error(promptText().tools.readPdf.errorProcess(stderr.trim())));
			resolvePromise(messages);
		});
	});
}

/** 子进程发回的消息整理成结果，渲染图存成资源。 */
function toResult(path: string, messages: readonly PdfMessage[], resources: Resources): IPdfResult {
	const done = messages.find(message => message.type === 'done')!;
	const pages = messages.filter(message => message.type === 'page').map(page => ({
		page: page.pageNumber, text: page.text, ...page.image && { image: resources.toolImage(Buffer.from(page.image), promptText().tools.readPdf.label(path, page.pageNumber)) },
	}));
	return { path, pageCount: done.pageCount, pages, nextPage: done.lastPage < done.pageCount ? done.lastPage + 1 : null };
}

/** 直接调用时的文字：每页一段，渲染图按顺序跟在后面；文字太长时截掉后面的。 */
function formatResult(result: IPdfResult): IToolText {
	const images: IInputImage[] = [];
	const parts = result.pages.map(page => {
		if (page.image) images.push(page.image);
		const text = page.text || promptText().tools.readPdf.noText;
		return `${promptText().tools.readPdf.pageHeader(page.page, page.image ? images.length : undefined)}\n${text}`;
	});
	const first = result.pages[0]?.page ?? 0;
	const last = result.pages.at(-1)?.page ?? 0;
	let text = [promptText().tools.readPdf.header(result.path, result.pageCount, first, last), ...parts].join('\n\n');
	if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + promptText().tools.readPdf.truncated(text.length - MAX_TEXT_CHARS);
	if (result.nextPage !== null) text += promptText().tools.readPdf.nextPage(result.nextPage);
	return { text, images };
}
