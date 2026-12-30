import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { IRequestDebugState, RequestDebugMode } from '../../../src/common/modelRequestDebug.ts';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';

const queryKey = queryKeys.modelRequestDebug;
const path = '/v1/model-request-debug';

export function useRequestDebug() {
	return useQuery({ queryKey, queryFn: ({ signal }) => api<IRequestDebugState>('GET', path, undefined, {}, signal) });
}

export function useSetRequestDebug() {
	const client = useQueryClient();
	return useMutation({
		mutationKey: queryKey,
		networkMode: 'always',
		mutationFn: (change: { mode: RequestDebugMode; version: string; confirmContent?: boolean }) => api<IRequestDebugState>('PUT', path, change),
		onSuccess: (result, change) => {
			client.setQueryData<IRequestDebugState>(queryKey, current => current?.version === change.version ? result : current);
		},
		onError: () => client.invalidateQueries({ queryKey }),
	});
}
