import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { pageInForeground } from './desktop/foreground.ts';
import { isDesktop } from './desktop/platform.ts';
import { notificationTargetPath, type INotificationDirective } from './lib/notificationDirective.ts';
import { isLoopbackHost, NotificationLeader, type IChannel, type ILockManager, type IServerNotification } from './lib/notificationLeader.ts';
import { usePreferences } from './stores.ts';
import { openTerminal } from './workbench/tabs.ts';

let coordinator: NotificationLeader | undefined;
let navigateCurrent: ((path: string) => void) | undefined;

function applyDirective(notification: IServerNotification): void {
	const directive: INotificationDirective = {
		...(notification.path ? { path: notification.path } : {}),
		...(notification.openOverview ? { overview: true } : {}),
		...(notification.openTerminalId ? { terminalId: notification.openTerminalId } : {}),
	};
	if (directive.overview) usePreferences.getState().set({ overviewOpen: true });
	if (directive.terminalId) openTerminal(directive.terminalId);
	const target = notificationTargetPath(directive);
	if (target) navigateCurrent?.(target);
}

function showBrowserNotification(notification: IServerNotification): void {
	const shown = new Notification(notification.title, { body: notification.body, tag: notification.tag });
	shown.onclick = () => {
		window.focus();
		applyDirective(notification);
		shown.close();
	};
}

function browserLeader(): NotificationLeader {
	if (coordinator) return coordinator;
	const createChannel = (): IChannel | undefined => {
		if (typeof BroadcastChannel === 'undefined') return undefined;
		const channel = new BroadcastChannel('reman-notifications');
		return {
			postMessage: message => channel.postMessage(message),
			addEventListener: (type, listener) => channel.addEventListener(type, listener as unknown as EventListener),
			removeEventListener: (type, listener) => channel.removeEventListener(type, listener as unknown as EventListener),
			close: () => channel.close(),
		};
	};
	const locks: ILockManager | undefined = typeof navigator !== 'undefined' && 'locks' in navigator && navigator.locks
		? { request: async (name, options, callback) => { await navigator.locks.request(name, options as LockOptions, async () => { await callback(); }); } }
		: undefined;
	coordinator = new NotificationLeader({
		createChannel,
		locks,
		createEventSource: url => {
			const source = new EventSource(url);
			return {
				addEventListener: (type, listener) => source.addEventListener(type, listener as EventListener),
				close: () => source.close(),
			};
		},
		streamUrl: after => `/v1/notifications/stream?client=browser${after ? `&after=${encodeURIComponent(after)}` : '&after=latest'}`,
		isSupported: () => typeof Notification !== 'undefined',
		getPermission: () => typeof Notification === 'undefined' ? 'denied' : Notification.permission,
		isVisible: () => document.visibilityState === 'visible',
		hasFocus: () => document.hasFocus(),
		pageInForeground,
		isLoopback: () => isLoopbackHost(location.hostname),
		showNotification: showBrowserNotification,
	});
	return coordinator;
}

/** 浏览器只允许在用户点击时请求通知权限，所以在打开通知时请求。返回是否允许了。 */
export async function requestNotificationPermission(): Promise<boolean> {
	if (typeof Notification === 'undefined') return false;
	const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
	coordinator?.notifyPermissionChanged();
	return permission === 'granted';
}

/**
 * 浏览器端通知：只有 leader 标签连运行时通知流并弹通知；其余标签通过 BroadcastChannel / Web Locks 协调。
 * 桌面壳里直接跳过，由桌面壳原生通知负责。浏览器有支持且获得权限后保持一条 SSE，设置开关由运行时过滤。
 */
export function useBrowserNotifications(): void {
	const navigate = useNavigate();
	useEffect(() => {
		if (isDesktop() || typeof Notification === 'undefined') return;
		const nav = (path: string) => navigate(path);
		navigateCurrent = nav;
		const leader = browserLeader();
		const onFocus = () => leader.notifyFocus();
		const onVisibility = () => {
			const visible = document.visibilityState === 'visible';
			leader.setVisible(visible);
			leader.notifyPermissionChanged();
			if (visible && document.hasFocus()) leader.notifyFocus();
		};
		const onPageHide = () => leader.unload();
		const onPageShow = (event: PageTransitionEvent) => {
			if (!event.persisted) return;
			leader.start();
			leader.setVisible(document.visibilityState === 'visible');
		};
		window.addEventListener('focus', onFocus);
		document.addEventListener('visibilitychange', onVisibility);
		window.addEventListener('pagehide', onPageHide);
		window.addEventListener('pageshow', onPageShow);
		let permissionStatus: PermissionStatus | undefined;
		const onPermissionChange = () => leader.notifyPermissionChanged();
		void navigator.permissions?.query({ name: 'notifications' as PermissionName }).then(status => {
			permissionStatus = status;
			status.addEventListener('change', onPermissionChange);
		}, () => undefined);
		leader.start();
		return () => {
			window.removeEventListener('focus', onFocus);
			document.removeEventListener('visibilitychange', onVisibility);
			window.removeEventListener('pagehide', onPageHide);
			window.removeEventListener('pageshow', onPageShow);
			permissionStatus?.removeEventListener('change', onPermissionChange);
			leader.stop();
			if (navigateCurrent === nav) navigateCurrent = undefined;
		};
	}, [navigate]);
}
