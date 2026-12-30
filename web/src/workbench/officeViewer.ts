import { officeImages, officeLoadOptions, type OfficeFormat } from './office.ts';
import type { IOfficePosition } from './tabs.ts';

/** 不把解析器交给标签状态。标签只保留阅读位置，切走时释放整个文档和 Worker。 */
export interface IOfficeViewer {
	zoomIn(): void | Promise<void>;
	zoomOut(): void | Promise<void>;
	fit(): void | Promise<void>;
	goTo?(index: number): void | Promise<void>;
	thumbnail?(index: number): Promise<ImageBitmap>;
}

interface IPreviewEvents {
	page(index: number, count: number): void;
	scale(scale: number, fit?: boolean): void;
	offset(offset: { x: number; y: number }): void;
	partial(): void;
	error(error: unknown): void;
}

/**
 * 使用可取消的引擎 load() 而非直接 viewer.load()。三种格式都能在解析中立即取消，
 * 幻灯片正文和缩略图也只解析一遍。按创建的反序释放：先视图，再引擎。
 */
export async function mountOffice(
	host: HTMLDivElement, format: OfficeFormat, bytes: ArrayBuffer, signal: AbortSignal,
	saved: IOfficePosition | undefined, events: IPreviewEvents,
): Promise<IOfficeViewer> {
	const resources: { destroy(): void }[] = [];
	const own = <T extends { destroy(): void }>(value: T): T => {
		if (signal.aborted) {
			value.destroy();
			signal.throwIfAborted();
		}
		resources.push(value);
		return value;
	};
	signal.throwIfAborted();
	signal.addEventListener('abort', () => {
		for (const item of resources.reverse()) item.destroy();
		host.replaceChildren();
	}, { once: true });
	const load = officeLoadOptions(format, signal);
	const options = {
		imageResources: officeImages, enableHyperlinks: false, zoomMax: 2.5,
		onError: events.error, onPartFailure: events.partial, onScaleChange: events.scale,
		errorPlaceholder: { title: '此部分无法预览', detail: '请下载原文件查看' },
	};
	const pages = { ...options, enableTextSelection: true, dpr: Math.min(window.devicePixelRatio, 2) };
	const index = saved?.index ?? 0;
	if (format === 'docx') {
		const { DocxDocument, DocxScrollViewer } = await import('@silurus/ooxml/docx');
		signal.throwIfAborted();
		const doc = own(await DocxDocument.load(bytes, load));
		if (!doc.pageCount) throw new Error('empty');
		let current = 0;
		const report = (page: number) => {
			current = page;
			events.page(page, doc.pageCount);
		};
		const view = own(DocxScrollViewer.fromDocument(host, doc, {
			...pages, gap: 12, overscan: 1, onVisiblePageChange: report,
		}));
		const goTo = (page: number) => {
			view.scrollToPage(page);
			// 窄屏上末页可能放不满视口，顶部仍是前一页的一部分。
			report(page);
		};
		const zoom = (change: () => void) => {
			const page = current;
			change();
			// 缩放后的页首可能落在小数像素，浏览器取整会把当前页误报成前一页。
			if (current !== page) goTo(page);
		};
		if (saved?.scale) view.setScale(saved.scale);
		if (index) goTo(Math.min(index, doc.pageCount - 1));
		events.scale(view.getScale());
		return {
			goTo, zoomIn: () => zoom(() => view.zoomIn()), zoomOut: () => zoom(() => view.zoomOut()),
			fit: () => zoom(() => view.fitWidth()),
		};
	}
	if (format === 'xlsx') {
		const { XlsxWorkbook, XlsxViewer } = await import('@silurus/ooxml/xlsx');
		signal.throwIfAborted();
		const book = own(await XlsxWorkbook.load(bytes, load));
		if (!book.sheetCount) throw new Error('empty');
		// fromWorkbook 自动异步打开第一张可见表。等首次绘制完成再恢复偏移，避免被初始化覆盖。
		let painted!: () => void;
		const firstSheet = new Promise<void>(resolve => { painted = resolve; });
		signal.addEventListener('abort', painted, { once: true });
		const view = own(XlsxViewer.fromWorkbook(host, book, {
			...options, showZoomSlider: false, hiddenSheetMode: 'skip', resizable: false,
			onSheetChange: (sheet, count) => { events.page(sheet, count); painted(); },
			onViewportChange: events.offset,
		}));
		if (index < book.sheetCount && index > 0 && !book.isHidden(index)) await view.goToSheet(index);
		await firstSheet;
		signal.removeEventListener('abort', painted);
		signal.throwIfAborted();
		if (saved?.scale) view.setScale(saved.scale);
		if (saved?.offset && view.sheetIndex === index) await view.setViewportOffset(saved.offset);
		events.scale(view.getScale());
		return { zoomIn: () => view.zoomIn(), zoomOut: () => view.zoomOut(), fit: () => view.setScale(1) };
	}

	const { PptxPresentation, PptxViewer } = await import('@silurus/ooxml/pptx');
	signal.throwIfAborted();
	const deck = own(await PptxPresentation.load(bytes, load));
	if (!deck.slideCount) throw new Error('empty');
	let fit = !saved?.scale;
	const canvas = document.createElement('canvas');
	host.append(canvas);
	const view = own(PptxViewer.fromPresentation(canvas, deck, {
		...pages, enableMediaPlayback: false, onSlideChange: events.page, onScaleChange: value => events.scale(value, fit),
		width: Math.max(1, Math.floor(Math.min(host.clientWidth, host.clientHeight * deck.slideWidth / deck.slideHeight))),
	}));
	await view.goToSlide(Math.min(index, deck.slideCount - 1));
	signal.throwIfAborted();
	if (saved?.scale) await view.setScale(saved.scale);
	events.scale(view.getScale(), fit);
	// 拖动工作台分隔线、最大化时仅自动调整“适合窗口”模式，不覆盖手动缩放。
	const resize = new ResizeObserver(() => {
		if (fit && !signal.aborted) void view.fitPage().catch(events.error);
	});
	own({ destroy: () => resize.disconnect() });
	resize.observe(host);
	return {
		zoomIn: () => { fit = false; return view.zoomIn(); },
		zoomOut: () => { fit = false; return view.zoomOut(); },
		fit: async () => { fit = true; await view.fitPage(); events.scale(view.getScale(), fit); },
		goTo: slide => view.goToSlide(slide),
		thumbnail: slide => deck.renderSlideToBitmap(slide, { width: 144, dpr: 1, imageResources: officeImages }),
	};
}
