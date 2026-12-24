import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useState } from 'react';
import { isDesktop } from './platform.ts';
import { listRuntimes, type IRuntimeInstance } from './runtimes.ts';

/** 读桌面壳的运行时列表，并跟着 runtimes-changed 事件刷新；浏览器里什么都不做。 */
export function useRuntimes(): { instances: IRuntimeInstance[] | undefined; error: string | undefined; reload: () => void } {
	const [instances, setInstances] = useState<IRuntimeInstance[]>();
	const [error, setError] = useState<string>();
	const reload = useCallback(() => {
		if (!isDesktop()) return;
		void listRuntimes().then(next => {
			setInstances(next);
			setError(undefined);
		}, reason => setError(reason instanceof Error ? reason.message : String(reason)));
	}, []);
	useEffect(() => {
		if (!isDesktop()) return;
		reload();
		let disposed = false;
		let stop: (() => void) | undefined;
		void listen('runtimes-changed', () => {
			if (!disposed) reload();
		}).then(unlisten => {
			if (disposed) unlisten();
			else stop = unlisten;
		}).catch(() => undefined);
		return () => {
			disposed = true;
			stop?.();
		};
	}, [reload]);
	return { instances, error, reload };
}
