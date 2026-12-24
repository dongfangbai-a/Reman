import { useQuery, useQueryClient, type QueryClient, type QueryFunctionContext, type UseQueryOptions } from '@tanstack/react-query';
import { useEffect } from 'react';
import { whenPageInForeground } from '../desktop/foreground.ts';
import { usePageInForeground } from '../lib/usePageInForeground.ts';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';
import type { IUsageOverview, UsageGranularityInput, UsageRange } from './types.ts';

/** 用量看板：只在页面已打开且在前台时每 60 秒刷新，离开页面或切到后台不产生请求。 */
export const USAGE_OVERVIEW_POLL_MS = 60_000;

export function usageOverviewQueryOptions(range: UsageRange, timeZone: string, granularity: UsageGranularityInput, active: boolean) {
	return {
		queryKey: queryKeys.usageOverview(range, timeZone, granularity),
		queryFn: async ({ signal }: QueryFunctionContext) => {
			// 断网时排队的查询恢复联网后可能正好在后台：等回到前台再发，不在用户看不到时去查数据库。
			await whenPageInForeground(signal);
			const path = `/v1/usage/overview?range=${range}&timeZone=${encodeURIComponent(timeZone)}&granularity=${granularity}`;
			return (await api<{ usage: IUsageOverview }>('GET', path, undefined, {}, signal)).usage;
		},
		staleTime: USAGE_OVERVIEW_POLL_MS,
		enabled: active,
		refetchInterval: active ? USAGE_OVERVIEW_POLL_MS : false,
		refetchIntervalInBackground: false,
		refetchOnWindowFocus: false,
		// 不自动重试：失败后由用户点「重试」或等下一次正常刷新，免得重试计时在后台也发请求。
		retry: false,
		placeholderData: (previous: IUsageOverview | undefined) => previous,
	} satisfies UseQueryOptions<IUsageOverview>;
}

/** 取消某个范围还没完成的用量查询：离开页面、切到后台或换范围时调用。 */
export function cancelUsageOverview(queryClient: QueryClient, range: UsageRange, timeZone: string, granularity: UsageGranularityInput): void {
	void queryClient.cancelQueries({ queryKey: queryKeys.usageOverview(range, timeZone, granularity) });
}

export function useUsageOverview(range: UsageRange, timeZone: string, granularity: UsageGranularityInput = 'auto') {
	const active = usePageInForeground();
	const queryClient = useQueryClient();
	// 依赖变了（换范围、切到后台）或离开页面时，取消上一个范围还没完成的请求：
	// 运行时的统计查询是同步的，浏览器取消不了已经发出去的那一次，但之后的重试、联网恢复都不会再发生。
	useEffect(() => () => cancelUsageOverview(queryClient, range, timeZone, granularity), [queryClient, range, timeZone, granularity, active]);
	return useQuery(usageOverviewQueryOptions(range, timeZone, granularity, active));
}
