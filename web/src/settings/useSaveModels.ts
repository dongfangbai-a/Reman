import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client.ts';
import { queryKeys } from '../api/keys.ts';
import type { IModelList } from '../api/types.ts';
import { modelSettingsInput, type ModelsInput } from './modelPage.ts';

/** 模型设置由整份配置替换。行内开关、默认设置、弹窗共用同一写入队列，轮到自己再读取最新本地配置。 */
export function useSaveModels() {
	const client = useQueryClient();
	const { mutateAsync } = useMutation({
		scope: { id: 'model-settings' }, networkMode: 'always', retry: false, gcTime: 0,
		mutationFn: async (change: (input: ModelsInput, current: IModelList) => ModelsInput) => {
			const current = await api<IModelList>('GET', '/v1/models');
			if (current.error) throw new Error(current.error);
			const next = change(modelSettingsInput(current), current);
			const saved = await api<IModelList>('PUT', '/v1/models', next);
			await client.cancelQueries({ queryKey: queryKeys.models, exact: true });
			client.setQueryData(queryKeys.models, saved);
		},
		onError: () => client.invalidateQueries({ queryKey: queryKeys.models, exact: true }),
	});
	return mutateAsync;
}
