import { useSyncExternalStore } from 'react';
import { pageInForeground, subscribePageInForeground } from '../desktop/foreground.ts';

/** 页面在不在前台：浏览器看可见性和窗口焦点，桌面壳看 Tauri 窗口焦点。状态变化会触发重画。 */
export function usePageInForeground(): boolean {
	return useSyncExternalStore(subscribePageInForeground, pageInForeground, () => true);
}
