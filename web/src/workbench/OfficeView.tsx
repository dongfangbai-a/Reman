import clsx from 'clsx';
import { ChevronLeft, ChevronRight, GalleryHorizontal, Maximize, Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ILocalFileInfo } from '../api/types.ts';
import { IconButton } from '../ui/Button.tsx';
import { CenteredMessage } from '../ui/CenteredMessage.tsx';
import { fileContentUrl } from './FileLink.tsx';
import { officeError, readOfficeFile, type OfficeFormat } from './office.ts';
import { mountOffice, type IOfficeViewer } from './officeViewer.ts';
import { fileViewState, saveFileViewState, type IOfficePosition } from './tabs.ts';

/** 仅在选中标签时挂载。关闭、切走、刷新和加载失败都会取消读取并释放预览。 */
export default function OfficeView({ file, format, onError }: { file: ILocalFileInfo; format: OfficeFormat; onError: () => void }) {
	const host = useRef<HTMLDivElement>(null);
	const [viewer, setViewer] = useState<IOfficeViewer>();
	const [error, setError] = useState<string>();
	const [partial, setPartial] = useState(false);
	const [scale, setScale] = useState(1);
	const [page, setPage] = useState({ index: 0, count: 0 });
	const [thumbnails, setThumbnails] = useState(false);
	const { path, size, modifiedAt } = file;
	const fail = useRef<(error: unknown) => void>(() => {});

	useEffect(() => {
		const container = host.current!;
		const controller = new AbortController();
		const { signal } = controller;
		const saved = fileViewState(path).office;
		let position: IOfficePosition = { index: 0 };
		let ready = false;
		const remember = (change: Partial<IOfficePosition>) => {
			position = { ...position, ...change };
			if (ready) saveFileViewState(path, { office: position });
		};
		const timeout = window.setTimeout(() => stop('预览加载超时，可刷新重试'), 30_000);
		function stop(message: string) {
			if (signal.aborted) return;
			window.clearTimeout(timeout);
			controller.abort();
			setViewer(undefined);
			setError(message);
			onError();
		}
		const failed = (reason: unknown) => stop(officeError(reason));
		fail.current = failed;
		async function open() {
			const data = await readOfficeFile(fileContentUrl(path, { version: modifiedAt }), format, size!, signal);
			const view = await mountOffice(container, format, data, signal, saved, {
				page(index, count) {
					if (signal.aborted) return;
					setPage({ index, count });
					remember({ index });
				},
				scale(value, fit) {
					if (signal.aborted) return;
					setScale(value);
					remember({ scale: fit ? undefined : value });
				},
				offset(offset) { if (!signal.aborted) remember({ offset }); },
				partial() { if (!signal.aborted) setPartial(true); },
				error: failed,
			});
			if (signal.aborted) return;
			window.clearTimeout(timeout);
			ready = true;
			remember({});
			setViewer(view);
		}
		void open().catch(failed);
		return () => {
			window.clearTimeout(timeout);
			controller.abort();
		};
	}, [path, size, modifiedAt, format, onError]);

	if (error) return <CenteredMessage title="无法预览此文件" detail={`${error}。可下载原文件查看。`} />;
	// 异步操作属于发起它的那一版预览，切走后不把迟到的结果报到另一个标签。
	const run = async (action: () => void | Promise<void>) => {
		const failed = fail.current;
		try { await action(); } catch (reason) { failed(reason); }
	};
	const goTo = (index: number) => {
		if (index >= 0 && index < page.count) void run(() => viewer?.goTo?.(index));
	};
	const fit = format === 'xlsx' ? '恢复 100%' : format === 'docx' ? '适合宽度' : '适合窗口';
	return (
		<div className="relative flex size-full flex-col bg-pane">
			<div className="flex min-h-9 shrink-0 flex-wrap items-center justify-center gap-x-1 border-b border-line bg-page px-2 py-1 text-xs text-fg-2">
				{viewer?.thumbnail && <IconButton label="幻灯片缩略图" aria-pressed={thumbnails} className={clsx('size-7', thumbnails && 'bg-selected')} onClick={() => setThumbnails(!thumbnails)}><GalleryHorizontal size={15} /></IconButton>}
				{viewer?.goTo && <>
					<IconButton label="上一页" className="size-7" disabled={page.index <= 0} onClick={() => goTo(page.index - 1)}><ChevronLeft size={16} /></IconButton>
					<span className="tabular-nums" aria-live="polite">{page.index + 1} / {page.count}</span>
					<IconButton label="下一页" className="size-7" disabled={page.index + 1 >= page.count} onClick={() => goTo(page.index + 1)}><ChevronRight size={16} /></IconButton>
					<span className="mx-1 h-3 w-px bg-line" />
				</>}
				{viewer && <>
					<IconButton label="缩小" className="size-7" onClick={() => void run(viewer.zoomOut)}><Minus size={15} /></IconButton>
					<span className="w-10 text-center tabular-nums">{Math.round(scale * 100)}%</span>
					<IconButton label="放大" className="size-7" onClick={() => void run(viewer.zoomIn)}><Plus size={15} /></IconButton>
					<IconButton label={fit} className="size-7" onClick={() => void run(viewer.fit)}><Maximize size={14} /></IconButton>
					{format === 'xlsx' && <span className="ml-2 text-[11px] text-fg-3" title="公式只显示文件中保存的结果，可能缺失或过期">不重算公式</span>}
				</>}
			</div>
			{partial && <div role="status" className="shrink-0 px-2 py-1 text-center text-xs text-warning">部分内容无法预览，请以原文件为准</div>}
			<div ref={host} className={clsx('min-h-0 flex-1', format === 'xlsx' && 'bg-white text-black [color-scheme:light]', format === 'pptx' ? 'flex overflow-auto [&>*]:m-auto [&>*]:shrink-0' : 'overflow-hidden')} />
			{thumbnails && viewer?.thumbnail && <SlideStrip render={viewer.thumbnail} current={page.index} count={page.count} goTo={goTo} />}
			{!viewer && <div className="absolute inset-0 bg-page" role="status"><CenteredMessage title="正在打开文件…" /></div>}
		</div>
	);
}

/** 只为当前页附近的五张幻灯片串行生成缩略图，不为整个演示文稿保留位图。 */
function SlideStrip({ render, current, count, goTo }: { render: NonNullable<IOfficeViewer['thumbnail']>; current: number; count: number; goTo: (index: number) => void }) {
	const strip = useRef<HTMLDivElement>(null);
	const start = Math.max(0, Math.min(count - 5, current - 2));
	useEffect(() => {
		let cancelled = false;
		const canvases = strip.current!.querySelectorAll('canvas');
		async function paint() {
			for (const [offset, canvas] of canvases.entries()) {
				if (cancelled) return;
				try {
					const bitmap = await render(start + offset);
					try {
						if (cancelled) return;
						canvas.width = bitmap.width;
						canvas.height = bitmap.height;
						canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
					} finally { bitmap.close(); }
				} catch { /* 缩略图不可用时仍可点页码，不影响正文。 */ }
			}
		}
		void paint();
		return () => { cancelled = true; };
	}, [render, start]);
	return (
		<div ref={strip} className="flex shrink-0 justify-center gap-2 border-t border-line bg-page p-2">
			{Array.from({ length: Math.min(5, count) }, (_, i) => start + i).map(index => (
				<button type="button" key={index} aria-label={`第 ${index + 1} 张幻灯片`} aria-current={index === current} className={clsx('flex min-w-0 max-w-24 flex-1 flex-col items-center rounded border p-0.5 text-[11px]', index === current ? 'border-accent text-accent' : 'border-line text-fg-2 hover:bg-hover')} onClick={() => goTo(index)}>
					<canvas className="h-12 w-full object-contain" />{index + 1}
				</button>
			))}
		</div>
	);
}
