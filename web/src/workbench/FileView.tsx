import { keepPreviousData, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { CircleAlert, Code, Download, Eye, FileText, LoaderCircle, RotateCw } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState, useCallback } from 'react';
import { api } from '../api/client.ts';
import type { ILocalFileInfo } from '../api/types.ts';
import { Markdown } from '../chat/Markdown.tsx';
import { useAttachmentDownload } from '../chat/downloads.ts';
import { formatSize, shortTime } from '../lib/format.ts';
import { highlight } from '../lib/highlight.ts';
import { IconButton } from '../ui/Button.tsx';
import { CenteredMessage } from '../ui/CenteredMessage.tsx';
import { loadCode } from '../ui/ErrorBoundary.tsx';
import { fileContentUrl } from './FileLink.tsx';
import { officeFormat, officeSizeError } from './office.ts';
import { directoryOf } from './paths.ts';
import { fileViewState, reloadFile, saveFileViewState, useFileReloads } from './tabs.ts';

const OfficeView = lazy(() => loadCode(() => import('./OfficeView.tsx')));

/** 文本最多显示开头这么多字节，超出的可以下载看全部。 */
const MAX_TEXT_BYTES = 1024 * 1024;
/** 超过这么多字的文本不高亮：太慢。 */
const MAX_HIGHLIGHT_CHARS = 200_000;
/** 回到标签时等内容长到上次的位置，最多等这么久；还不够长（文件变短了）就停在最后。 */
const RESTORE_TIMEOUT_MS = 10_000;
/** 这些事说明使用者自己在滚，不再替他滚回上次的位置。 */
const USER_SCROLL_EVENTS = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;

/** 工作台里预览的一个文件：第二行是路径、大小、修改时间和操作，下面按类型显示内容。 */
export function FileView({ path }: { path: string }) {
	const reloads = useFileReloads(state => state[path] ?? 0);
	// 切到这个标签（重新挂上）、点了链接或刷新时重新读；读的时候先显示原来的，不闪。
	const info = useQuery({
		queryKey: ['file', path, reloads],
		queryFn: () => api<ILocalFileInfo>('GET', `/v1/files?path=${encodeURIComponent(path)}`),
		staleTime: 0,
		retry: false,
		placeholderData: keepPreviousData,
	});
	const [source, setSource] = useState(() => fileViewState(path).source);
	const toggleSource = () => {
		setSource(!source);
		saveFileViewState(path, { source: !source });
	};
	const scroll = useRememberedScroll(path);
	const [contentError, setContentError] = useState(false);
	const markContentError = useCallback(() => setContentError(true), []);
	useEffect(() => setContentError(false), [path, reloads]);
	const file = info.data;
	// 重开或刷新 Office 标签时不能沿用上次缓存的大小决定是否读正文。
	const office = file?.kind === 'file' ? officeFormat(file.mime) : undefined;
	const loading = (!file || (office !== undefined && info.isFetching)) && !info.isError;
	const blocked = office && officeSizeError(office, file?.size);
	const showLoading = useDelayedTrue(loading);
	const failed = info.isError || contentError;
	const downloadUrl = file?.kind === 'file' ? fileContentUrl(path, { download: true }) : undefined;
	const download = useAttachmentDownload(downloadUrl, file?.name ?? '', path);
	const downloadLabel = download.state === 'downloaded' ? '已下载，点击再次下载' : `下载 ${file?.name ?? ''}`;
	const renderable = file?.mime === 'text/markdown' || file?.mime === 'text/html' || file?.mime === 'application/xhtml+xml';
	const directory = directoryOf(path);
	return (
		<>
			<div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-pane px-3 py-1.5 text-xs">
				<div className="flex min-w-48 flex-1 items-center gap-1.5 text-fg-2" title={path}>
					<FileText size={14} className="shrink-0 text-fg-3" />
					{/* 太长时截掉目录，留着文件名。 */}
					<span className="min-w-0 truncate font-mono text-[11px] text-fg-3">{path.slice(0, directory.length)}</span>
					<span className="-ml-1.5 shrink-0 font-mono text-[11px]">{path.slice(directory.length)}</span>
					{file?.kind === 'file' && <span className="shrink-0 text-fg-3">· {formatSize(file.size!)} · {shortTime(file.modifiedAt)}</span>}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{renderable && (
						<IconButton label={source ? '显示渲染结果' : '源码'} className="size-6" onClick={toggleSource}>
							{source ? <Eye size={14} /> : <Code size={14} />}
						</IconButton>
					)}
					<IconButton label="刷新" className="size-6" onClick={() => reloadFile(path)}><RotateCw size={14} /></IconButton>
					{showLoading && (
						<span role="status" aria-label="正在读取文件" title="正在读取文件" className="flex size-6 items-center justify-center text-accent">
							<LoaderCircle size={14} className="animate-spin" />
						</span>
					)}
					{failed && (
						<span role="img" aria-label="文件打开失败，点刷新重试" title="文件打开失败，点刷新重试" className="flex size-6 items-center justify-center text-danger">
							<CircleAlert size={14} />
						</span>
					)}
					{!showLoading && file?.kind === 'file' && (
						<IconButton
							label={downloadLabel}
							className={clsx('size-6', download.state === 'downloaded' && 'text-fg-3')}
							onClick={download.download}
						>
							<Download size={14} />
						</IconButton>
					)}
				</div>
			</div>
			<div ref={scroll.ref} onScroll={scroll.onScroll} className="min-h-0 flex-1 overflow-auto">
				{info.isError && <CenteredMessage title="无法打开文件" detail={info.error.message} />}
				{file && !office && <FileContent key={reloads} file={file} source={source} onError={markContentError} />}
				{file && office && !loading && !info.isError && (blocked
					? <CenteredMessage title={blocked} detail="可下载后使用本机办公软件打开" action={{ label: '下载原文件', onClick: download.download }} />
					: <Suspense fallback={<CenteredMessage title="正在加载预览组件…" />}>
						<OfficeView key={`${reloads}:${file.modifiedAt}:${file.size}`} file={file} format={office} onError={markContentError} />
					</Suspense>)}
			</div>
		</>
	);
}

/**
 * 记住这个文件看到的位置。回来时内容可能晚一点才出来（缓存过期了要重新取，代码高亮也要一会儿）：
 * 等内容长到那个位置再滚过去，这期间使用者自己滚了就不再滚；替他滚的时候不记。
 */
function useRememberedScroll(path: string) {
	const ref = useRef<HTMLDivElement>(null);
	const restoring = useRef(false);
	useEffect(() => {
		const element = ref.current;
		const target = fileViewState(path).scrollTop;
		if (!element || target <= 0) return;
		restoring.current = true;
		const started = performance.now();
		let frame = 0;
		const stop = () => {
			restoring.current = false;
			cancelAnimationFrame(frame);
			for (const type of USER_SCROLL_EVENTS) element.removeEventListener(type, stop);
		};
		const step = () => {
			const max = element.scrollHeight - element.clientHeight;
			element.scrollTop = Math.min(target, max);
			if (max >= target || performance.now() - started > RESTORE_TIMEOUT_MS) stop();
			else frame = requestAnimationFrame(step);
		};
		for (const type of USER_SCROLL_EVENTS) element.addEventListener(type, stop, { passive: true });
		step();
		return stop;
	}, [path]);
	const onScroll = () => {
		if (!restoring.current && ref.current) saveFileViewState(path, { scrollTop: ref.current.scrollTop });
	};
	return { ref, onScroll };
}

function FileContent({ file, source, onError }: { file: ILocalFileInfo; source: boolean; onError: () => void }) {
	const [failedUrl, setFailedUrl] = useState<string>();
	if (file.kind === 'directory') return <CenteredMessage title="该路径是文件夹" />;
	const mime = file.mime!;
	const url = fileContentUrl(file.path, { version: file.modifiedAt });
	const setFailed = () => { setFailedUrl(url); onError(); };
	if (failedUrl === url) return <CenteredMessage title="浏览器无法播放该格式" detail="可下载后使用其他程序打开" />;
	if (mime.startsWith('image/')) return <ImageView url={url} name={file.name} onError={setFailed} />;
	if (mime === 'application/pdf') return <iframe src={url} title={file.name} className="size-full" onError={setFailed} />;
	if (mime.startsWith('audio/')) return <div className="p-4"><audio controls src={url} onError={setFailed} className="w-full" /></div>;
	if (mime.startsWith('video/')) return <div className="flex h-full items-center justify-center bg-black"><video controls src={url} onError={setFailed} className="max-h-full max-w-full" /></div>;
	if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/xhtml+xml') return <TextFile file={file} source={source} onError={onError} />;
	return <CenteredMessage title={file.name} detail={`${formatSize(file.size!)} · ${mime} · 无法预览，可下载`} />;
}

/** 图片放不下时缩小到放得下，点击看原尺寸。 */
function ImageView({ url, name, onError }: { url: string; name: string; onError: () => void }) {
	const [natural, setNatural] = useState(false);
	return (
		<div className={clsx('flex min-h-full p-3', !natural && 'items-center justify-center')}>
			<img src={url} alt={name} onError={onError} onClick={() => setNatural(value => !value)} className={clsx(natural ? 'max-w-none cursor-zoom-out' : 'max-h-full max-w-full cursor-zoom-in')} />
		</div>
	);
}

/** 文本类文件：只读开头 1 MB。Markdown 和 HTML 默认渲染，可以切到源码。 */
function TextFile({ file, source, onError }: { file: ILocalFileInfo; source: boolean; onError: () => void }) {
	const truncated = file.size! > MAX_TEXT_BYTES;
	const text = useQuery({
		queryKey: ['fileText', file.path, file.modifiedAt, file.size],
		queryFn: async () => {
			const response = await fetch(fileContentUrl(file.path), { headers: truncated ? { Range: `bytes=0-${MAX_TEXT_BYTES - 1}` } : {} });
			if (!response.ok) throw new Error(`读取失败（${response.status}）`);
			return response.text();
		},
		staleTime: 0,
		retry: false,
		// 文件变了重新读时先留着原来的内容，读到了再换上。
		placeholderData: keepPreviousData,
	});
	useEffect(() => { if (text.isError) onError(); }, [text.isError, onError]);
	if (text.isError) return <CenteredMessage title={text.error.message} />;
	if (text.data === undefined) return null;
	const note = truncated && <div className="border-b border-line bg-pane px-3 py-1 text-xs text-fg-3">文件过大，仅显示开头 1 MB</div>;
	if (!source && file.mime === 'text/markdown') return <>{note}<div className="px-5 py-4 text-sm"><Markdown text={text.data} file={file.path} /></div></>;
	// 放在不同源的沙箱里：页面的脚本照常执行，但拿不到网页端的登录状态。
	if (!source && (file.mime === 'text/html' || file.mime === 'application/xhtml+xml')) return <iframe sandbox="allow-scripts" srcDoc={text.data} title={file.name} className="size-full bg-white" />;
	return <>{note}<CodeLines code={text.data} language={/\.([^./\\]+)$/.exec(file.path)?.[1] ?? ''} /></>;
}

/**
 * 带行号的代码：按扩展名高亮，太长或不认识的语言显示纯文本。
 * 行号是左边单独的一列，复制时不带。不用 CSS 计数器画在每行前面：行多时 Edge 里拖动分隔线会一卡一卡的。
 */
function CodeLines({ code, language }: { code: string; language: string }) {
	const text = code.replace(/\n$/, '');
	const [highlighted, setHighlighted] = useState<{ html: string; lines: number }>();
	useEffect(() => {
		let cancelled = false;
		// 换了内容时，高亮好之前先显示原来的（行号也是原来的）；新内容太长不高亮时直接显示纯文本。
		if (text.length <= MAX_HIGHLIGHT_CHARS) void highlight(text, language).then(html => !cancelled && setHighlighted(html === undefined ? undefined : { html, lines: lineCount(text) }));
		else setHighlighted(undefined);
		return () => {
			cancelled = true;
		};
	}, [text, language]);
	const lines = highlighted?.lines ?? lineCount(text);
	return (
		<div className="flex w-max min-w-full px-3 py-2 font-mono text-[12.5px] leading-relaxed">
			<pre aria-hidden className="m-0 mr-[1em] min-w-[2.5em] shrink-0 select-none text-right text-fg-3">{Array.from({ length: lines }, (_, index) => index + 1).join('\n')}</pre>
			{highlighted
				? <div className="[&_pre]:m-0 [&_pre]:bg-transparent!" dangerouslySetInnerHTML={{ __html: highlighted.html }} />
				: <pre className="m-0"><code>{text}</code></pre>}
		</div>
	);
}

function lineCount(text: string): number {
	let count = 1;
	for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) count++;
	return count;
}

/** 加载状态至少持续到超过 delay 才显示，本地很快的请求不会闪一下。 */
function useDelayedTrue(value: boolean, delay = 180): boolean {
	const [shown, setShown] = useState(false);
	useEffect(() => {
		if (!value) {
			setShown(false);
			return;
		}
		const timer = window.setTimeout(() => setShown(true), delay);
		return () => window.clearTimeout(timer);
	}, [value, delay]);
	return shown;
}
