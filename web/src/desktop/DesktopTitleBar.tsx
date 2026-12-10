import { getCurrentWindow } from '@tauri-apps/api/window';
import { Minus, Square, X } from 'lucide-react';
import { DesktopUpdateControls } from './DesktopUpdateControls.tsx';

/** Tauri 会在所有 webview 里注入 isTauri；浏览器里打开时没有这个标题栏。 */
export function isDesktop(): boolean {
	return (window as unknown as { isTauri?: boolean }).isTauri === true;
}

/**
 * 桌面壳使用无边框窗口，这里代替原生标题栏。颜色和左侧成员列一样，
 * 拖拽、双击最大化由 data-tauri-drag-region 处理。
 */
export function DesktopTitleBar() {
	if (!isDesktop()) return null;
	const appWindow = getCurrentWindow();
	const run = (action: () => Promise<void>) => {
		void action().catch(error => console.error('窗口操作失败：', error));
	};
	return (
		<div
			data-tauri-drag-region="deep"
			className="flex h-8 shrink-0 select-none items-center border-b border-line bg-pane pl-3 text-xs text-fg-2"
		>
			<img src="/favicon.ico" alt="" className="mr-2 size-4" draggable={false} />
			<span className="font-medium text-fg">Reman</span>
			<div className="flex h-full min-w-0 flex-1 items-stretch">
				<DesktopUpdateControls />
				<button
					type="button"
					className="flex w-11 items-center justify-center hover:bg-hover hover:text-fg"
					aria-label="最小化"
					title="最小化"
					onClick={() => run(() => appWindow.minimize())}
				>
					<Minus size={14} aria-hidden />
				</button>
				<button
					type="button"
					className="flex w-11 items-center justify-center hover:bg-hover hover:text-fg"
					aria-label="最大化或还原"
					title="最大化或还原"
					onClick={() => run(() => appWindow.toggleMaximize())}
				>
					<Square size={11} aria-hidden />
				</button>
				<button
					type="button"
					className="flex w-11 items-center justify-center hover:bg-danger hover:text-white"
					aria-label="关闭"
					title="关闭"
					onClick={() => run(() => appWindow.close())}
				>
					<X size={15} aria-hidden />
				</button>
			</div>
		</div>
	);
}
