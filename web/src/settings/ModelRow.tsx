import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { Check, Copy, Ellipsis, Network, Pencil, Star, Trash2, UsersRound } from 'lucide-react';
import { useState } from 'react';
import type { IModelEntry, IModelList } from '../api/types.ts';
import { useCopy } from '../lib/clipboard.ts';
import { errorMessage } from '../lib/errors.ts';
import { IconButton } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { MenuContent, MenuItem, MenuSeparator } from '../ui/Menu.tsx';
import { Highlighted } from '../ui/SearchBox.tsx';
import { Switch } from '../ui/Switch.tsx';
import { contextSize } from './modelCatalog.ts';
import { availableForSubordinate, changeModel, matchesModel, type ModelChange, type ProviderView } from './modelPage.ts';
import { ModelTestButton, ModelTestStatus, useModelTestResult } from './ModelTest.tsx';
import { useSaveModels } from './useSaveModels.ts';

export const rowLayout = 'items-center gap-x-2 px-3 @[740px]:grid-cols-[minmax(0,1fr)_72px_84px_84px_110px_96px] @[740px]:pl-5';
const tag = 'inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-medium leading-4';

export function ModelRow({ provider, list, model, users, words, onEdit, onDelete }: {
	provider: ProviderView; list: IModelList; model: IModelEntry; users: string[]; words: string[];
	onEdit: () => void; onDelete: () => void;
}) {
	const ref = { provider: provider.id, model: model.model };
	const main = matchesModel(list.defaultModel, ref);
	const sub = matchesModel(list.defaultSubMemberModel, ref);
	const compact = list.compactionModel?.enabled && matchesModel(list.compactionModel, ref);
	const tested = useModelTestResult(ref);
	const { state, copy } = useCopy();
	const save = useSaveModels();
	const [pending, setPending] = useState<ModelChange>();
	const [confirm, setConfirm] = useState(false);
	const [error, setError] = useState<string>();
	const label = `${provider.id} / ${model.model}`;
	const busy = !!pending;
	const commit = async (change: ModelChange) => {
		if (busy) return;
		setError(undefined);
		setPending(change);
		try {
			await save((input, current) => changeModel(input, current, ref, change));
			setConfirm(false);
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setPending(undefined);
		}
	};
	const toggleAllocation = (value: boolean) => {
		if (!value && sub) {
			setError(undefined);
			setConfirm(true);
		} else void commit({ field: 'allowMemberAllocation', value });
	};
	return (
		<div className="transition-colors hover:bg-hover first:border-t first:border-line @[740px]:first:border-t-0">
			<div className={clsx(rowLayout, 'grid grid-cols-[minmax(0,1fr)_auto] gap-y-2 py-2.5 text-[13px] @[740px]:min-h-12 @[740px]:py-2')}>
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
						<span title={label} className={clsx('min-w-0 [overflow-wrap:anywhere]', model.displayName === model.model ? 'font-mono' : 'font-medium')}>
							<Highlighted text={model.displayName} words={words} />
						</span>
						{(main || sub || compact || users.length > 0) && <span className="flex flex-wrap items-center gap-1">
							{main && <span className={clsx(tag, 'bg-accent-soft text-accent')}>默认模型</span>}
							{sub && <span className={clsx(tag, 'bg-attention-soft text-attention')}>下属默认</span>}
							{compact && <span className={clsx(tag, 'bg-series-3/10 text-series-3')}>整理模型</span>}
							{users.length > 0 && <span className="ml-1 inline-flex items-center gap-1 text-xs text-fg-2" title={`正在使用：${users.join('、')}`} aria-label={`${users.length} 位成员使用：${users.join('、')}`}>
								<UsersRound size={13} />{users.length}
							</span>}
						</span>}
					</div>
					{model.displayName !== model.model && <div className="mt-0.5 break-all font-mono text-xs text-fg-2"><Highlighted text={model.model} words={words} /></div>}
				</div>
				<div className="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-center text-xs text-fg-2 tabular-nums @[470px]:col-span-1 @[740px]:contents">
					<span title={model.contextWindow ? `上下文 ${model.contextWindow.toLocaleString()} tokens` : '未填写上下文长度，按 128k 计算'}>
						<span className="@[740px]:hidden">上下文 </span>{model.contextWindow ? contextSize(model.contextWindow) : '128k'}
					</span>
					<span className={!model.maxOutputTokens ? 'text-fg-3' : undefined} title={model.maxOutputTokens ? `请求输出上限 ${model.maxOutputTokens.toLocaleString()} tokens` : '不发送输出上限，使用供应商默认值'}>
						<span className="@[740px]:hidden">输出上限 </span>{model.maxOutputTokens ? contextSize(model.maxOutputTokens) : '默认'}
					</span>
				</div>
				<div className="col-span-2 flex flex-wrap items-center justify-between gap-2 text-xs text-fg-2 @[470px]:col-span-1 @[470px]:col-start-2 @[470px]:row-start-2 @[470px]:gap-4 @[740px]:contents">
					<div className="flex items-center justify-center gap-1.5">
						<span className="@[740px]:hidden">启用视觉</span>
						<Switch label={`${label} 启用视觉`} disabled={busy} checked={pending?.field === 'vision' ? pending.value : model.vision}
							onChange={value => void commit({ field: 'vision', value })} />
					</div>
					<div className="flex items-center justify-center gap-1.5">
						<span className="@[740px]:hidden">可为下属选用</span>
						<Switch label={`${label} 可为下属选用`} disabled={busy} onChange={toggleAllocation}
							checked={pending?.field === 'allowMemberAllocation' ? pending.value : model.allowMemberAllocation} />
					</div>
				</div>
				<div className="col-start-2 row-start-1 flex items-center justify-end @[740px]:col-auto @[740px]:row-auto">
					<ModelTestButton model={ref} />
					<IconButton label="编辑模型" disabled={busy} onClick={onEdit}><Pencil size={14} /></IconButton>
					<DropdownMenu.Root>
						<DropdownMenu.Trigger asChild><IconButton label={`更多操作：${label}`} disabled={busy}><Ellipsis size={17} /></IconButton></DropdownMenu.Trigger>
						<MenuContent align="end">
							<MenuItem disabled={main || provider.apiKey.undecryptable} className="data-[disabled]:opacity-50" onSelect={() => void commit({ field: 'defaultModel' })}>
								{main ? <Check size={14} /> : <Star size={14} />}设为默认模型
							</MenuItem>
							{availableForSubordinate(provider, model) && <MenuItem disabled={sub} className="data-[disabled]:opacity-50" onSelect={() => void commit({ field: 'defaultSubMemberModel' })}>
								{sub ? <Check size={14} /> : <Network size={14} />}设为下属默认模型
							</MenuItem>}
							<MenuItem onSelect={() => copy(model.model)}><Copy size={14} />复制模型名称</MenuItem>
							<MenuSeparator />
							<MenuItem className="text-danger" onSelect={onDelete}><Trash2 size={14} />删除模型</MenuItem>
						</MenuContent>
					</DropdownMenu.Root>
				</div>
			</div>
			{tested && <div className="flex flex-wrap gap-x-2 px-4 pb-2 text-xs"><ModelTestStatus result={tested} />{!tested.ok && <span className="min-w-0 break-all text-danger">{tested.error}</span>}</div>}
			{state !== 'idle' && <div role="status" className={clsx('px-4 pb-2 text-xs', state === 'copied' ? 'text-success' : 'text-danger')}>{state === 'copied' ? '已复制模型名称' : '复制失败'}</div>}
			{error && !confirm && <div role="alert" className="px-4 pb-2 text-xs text-danger">保存失败：{error}</div>}
			{confirm && <ConfirmDialog open title="关闭下属选用权限？" detail={<p className="break-words">「{model.displayName}」是新建下属成员的默认模型。关闭后会同时清除这项默认设置，不影响已有成员和普通默认模型。</p>}
				confirmLabel="关闭并清除默认设置" busy={busy} error={error} onOpenChange={open => { if (!open && !busy) { setConfirm(false); setError(undefined); } }}
				onConfirm={() => void commit({ field: 'allowMemberAllocation', value: false, confirmed: true })} />}
		</div>
	);
}
