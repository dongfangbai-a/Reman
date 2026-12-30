import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';
import type { IUnattended } from './types.ts';

const queryKey = queryKeys.unattended;

/** 运行时是唯一的状态来源，不存到客户端偏好里。 */
export function useUnattended() {
	return useQuery({
		queryKey,
		queryFn: ({ signal }) => api<IUnattended>('GET', '/v1/unattended', undefined, {}, signal),
	});
}

/** 两个入口共用请求状态；不要把离线时的开启动作排队到重连后执行。 */
export function useChangeUnattended() {
	const client = useQueryClient();
	const busy = useIsMutating({ mutationKey: queryKey }) > 0;
	const update = useMutation({
		mutationKey: queryKey,
		networkMode: 'always',
		mutationFn: (change: IUnattended & { approveIds?: readonly number[] }) => api<IUnattended>('PUT', '/v1/unattended', change),
		onSuccess: (result, change) => {
			// 另一端可能已再次切换，迟到的写响应不能覆盖新版本。
			client.setQueryData<IUnattended>(queryKey, current => current?.version === change.version ? result : current);
		},
		onError: () => client.invalidateQueries({ queryKey }),
	});
	return { busy, change: update.mutateAsync };
}
