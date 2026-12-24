import { getCurrentWindow } from '@tauri-apps/api/window';
import clsx from 'clsx';
import { Layers, Minus, Square, X } from 'lucide-react';
import { Link, useLocation } from 'react-router';
import { DesktopUpdateControls } from './DesktopUpdateControls.tsx';
import { isDesktop } from './platform.ts';
import { MAX_RUNNING_RUNTIMES, runningCount, runtimeReturnPath } from './runtimes.ts';
import { useRuntimes } from './useRuntimes.ts';

/**
 * 桌面壳使用无边框窗口，这里代替原生标题栏。颜色和左侧成员列一样，
 * 拖拽、双击最大化由 data-tauri-drag-region 处理。
 */
export function DesktopTitleBar() {
	const location = useLocation();
	const { instances } = useRuntimes();
	if (!isDesktop()) return null;
	const appWindow = getCurrentWindow();
	const active = instances?.find(instance => instance.active);
	const running = instances ? runningCount(instances) : 0;
	const onRuntimes = location.pathname === '/runtimes';
	const backTo = runtimeReturnPath(location.state);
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
			<Link
				to={onRuntimes ? backTo : '/runtimes'}
				state={onRuntimes ? location.state : { from: location.pathname + location.search }}
				aria-label={onRuntimes ? '关闭运行时管理' : '运行时管理'}
				aria-current={onRuntimes ? 'page' : undefined}
				title={onRuntimes ? '关闭运行时管理' : '管理运行时实例'}
				className={clsx(
					'ml-2 flex h-full shrink-0 items-center gap-1.5 px-2.5 transition-colors',
					onRuntimes ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
				)}
			>
				<Layers size={13} aria-hidden />
				<span>运行时</span>
				{instances && <span className="rounded bg-page px-1 text-[10px] leading-4 text-fg-3">{running}/{MAX_RUNNING_RUNTIMES}</span>}
				{onRuntimes && <X size={11} aria-hidden className="opacity-70" />}
			</Link>
			{active && !active.isDefault && (
				<span className="flex h-full max-w-40 shrink-0 items-center gap-1.5 border-l border-line px-2.5" title={`当前运行时：${active.name}（${active.dataDir}）`}>
					<span className={clsx('inline-block size-1.5 shrink-0 rounded-full', active.status === 'running' ? 'bg-success' : active.status === 'failed' ? 'bg-danger' : 'bg-fg-3')} aria-hidden />
					<span className="truncate">{active.name}</span>
				</span>
			)}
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
