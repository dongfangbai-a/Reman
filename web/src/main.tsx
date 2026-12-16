import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App.tsx';
import { DesktopTitleBar } from './desktop/DesktopTitleBar.tsx';
import { guardDesktopFileDrop } from './desktop/fileDrop.ts';
import { watchDesktopWindowFocus } from './desktop/foreground.ts';
import { isDesktop } from './desktop/platform.ts';
import './index.css';
import { trackDevicePixel } from './lib/devicePixel.ts';
import { ensureDesktopNotificationPermission } from './notifications.ts';
import { ErrorBoundary } from './ui/ErrorBoundary.tsx';

const queryClient = new QueryClient({
	defaultOptions: {
		// 数据靠运行时的事件刷新，不靠定时和窗口聚焦。
		queries: { staleTime: Infinity, refetchOnWindowFocus: false, retry: 1 },
	},
});

trackDevicePixel();
// 桌面壳里文件落在输入框以外不该把文件打开、链接拖进来不该让窗口跳走；浏览器里拖到别处本来就什么都不发生，不用管。
if (isDesktop()) {
	guardDesktopFileDrop();
	// WebView2 的 document.visibilityState 一直是 visible，系统通知的「不在前台」改看窗口焦点。
	watchDesktopWindowFocus();
	// 通知权限一开始没给过（壳会放行），启动就请求一次，默认打开的通知开关直接生效。
	ensureDesktopNotificationPermission();
}

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<BrowserRouter>
				<ErrorBoundary>
					<div className="flex h-full min-h-0 flex-col">
						<DesktopTitleBar />
						<div className="min-h-0 flex-1">
							<App />
						</div>
					</div>
				</ErrorBoundary>
			</BrowserRouter>
		</QueryClientProvider>
	</StrictMode>,
);
