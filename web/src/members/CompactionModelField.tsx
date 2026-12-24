import { useModels } from '../api/directory.ts';
import { Select } from '../ui/Select.tsx';
import { modelKey, REASONING_LABELS, type IAiForm } from './aiForm.ts';
import { ModelSelects } from './ModelSelects.tsx';

/** 跟随全局时只展示生效值，保存时仍只记来源。 */
export function CompactionModelField({ form, update }: { form: IAiForm; update: (patch: Partial<IAiForm>) => void }) {
	const models = useModels();
	const list = models.data;
	const global = list?.compactionModel;
	const custom = form.compactionMode === 'custom';
	const following = form.compactionMode === 'global';
	const conversation = form.model || (list?.defaultModel ? modelKey(list.defaultModel.provider, list.defaultModel.model) : '');
	const selected = custom ? form.compactionModel : following && global?.enabled ? modelKey(global.provider, global.model) : '';
	const [providerId, model] = selected.split('\n');
	const provider = list?.providers.find(item => item.id === providerId);
	const entry = provider?.models.find(item => item.model === model);
	const unavailable = selected && list && (!entry || provider?.apiKey.undecryptable);
	const [chatProvider, chatModel] = conversation.split('\n');
	const crossProvider = selected && providerId !== chatProvider;
	const chat = list?.providers.find(item => item.id === chatProvider)?.models.find(item => item.model === chatModel);
	return (
		<div className="space-y-2">
			<Select
				label="压缩模型" className="w-full" value={form.compactionMode}
				onChange={mode => update({ compactionMode: mode as IAiForm['compactionMode'] })}
				options={[
					{ value: 'conversation', label: '跟随对话模型' },
					{ value: 'global', label: '跟随全局设置' },
					{ value: 'custom', label: '单独指定' },
				]}
			/>
			{custom && (
				<ModelSelects compaction model={form.compactionModel} reasoning={form.compactionReasoning}
					onModel={compactionModel => update({ compactionModel })} onReasoning={compactionReasoning => update({ compactionReasoning })} />
			)}
			{custom && !selected && <div className="text-xs text-warning">{list?.providers.some(item => item.models.length) ? '请先选择压缩模型再保存。' : '请先在「设置 → 模型」中添加模型。'}</div>}
			{following && <div className="break-words text-xs text-fg-3">
				{models.isError || list?.error ? '无法读取全局模型设置' : !list ? '正在读取全局设置…' : global?.enabled
					? `${provider?.name ?? providerId} / ${entry?.displayName ?? model} · 思考：${global.reasoning ? REASONING_LABELS[global.reasoning] : '不指定'}`
					: '全局未开启，当前跟随对话模型'}
			</div>}
			{unavailable && <div className="text-xs text-danger">压缩模型不可用，请在{custom ? '此处重新选择' : '「设置 → 模型」中检查'}。整理失败时不会自动切换模型。</div>}
			{entry && selected !== conversation && (
				<div className="text-xs leading-5 text-fg-3">
					{crossProvider && '整理涉及的历史、成员设定、长期记忆和工具结果会发给所选供应商。'}
					不同模型可能无法复用对话缓存。{chat && (entry.contextWindow ?? 128_000) < (chat.contextWindow ?? 128_000) && '压缩窗口较小，可能需要分段请求。'}
				</div>
			)}
		</div>
	);
}
