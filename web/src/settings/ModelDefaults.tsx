import { Settings2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { IModelList, IModelRef, IMember } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { REASONING_LABELS } from '../members/aiForm.ts';
import { HelpTip } from '../ui/HelpTip.tsx';
import { Select } from '../ui/Select.tsx';
import { Switch } from '../ui/Switch.tsx';
import { availableForSubordinate, changeModel, matchesModel, modelOptions, type ModelsInput } from './modelPage.ts';
import { useSaveModels } from './useSaveModels.ts';

function Setting({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="flex items-center gap-1.5 text-[13px] font-medium text-fg-2">{label}<HelpTip label={label}>{hint}</HelpTip></div>
			{children}
		</div>
	);
}

const subLabel = '新建下属成员的默认模型';
const efforts = [{ value: '', label: '不指定' }, ...Object.entries(REASONING_LABELS).map(([value, label]) => ({ value, label }))];
type Option = ReturnType<typeof modelOptions>[number];
const modelTitle = (item?: Option) => item && `${item.provider.id} / ${item.entry.model}`;

export function ModelDefaults({ list, followers }: { list: IModelList; followers: readonly IMember[] }) {
	const save = useSaveModels();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const { defaultModel, defaultSubMemberModel: sub } = list;
	const options = modelOptions(list.providers);
	const available = options.filter(item => !item.provider.apiKey.undecryptable);
	const selected = options.find(item => matchesModel(defaultModel, item.ref));
	const selectedSub = options.find(item => matchesModel(sub, item.ref));
	const authorized = options.filter(item => availableForSubordinate(item.provider, item.entry) || item === selectedSub);
	const update = async (patch: Pick<ModelsInput, 'defaultReasoning' | 'defaultSubMemberModel'> | { defaultModel: IModelRef }) => {
		setBusy(true);
		setError(undefined);
		try {
			await save((input, current) => {
				if ('defaultModel' in patch) return changeModel(input, current, patch.defaultModel, { field: 'defaultModel' });
				if (patch.defaultSubMemberModel) return changeModel(input, current, patch.defaultSubMemberModel, { field: 'defaultSubMemberModel' });
				return { ...input, ...patch };
			});
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	return (
		<section className="rounded-xl border border-line bg-raised px-4 pt-4 sm:px-5">
			<h2 className="mb-3 flex items-center gap-2 font-semibold"><Settings2 size={16} className="text-accent" />默认设置</h2>
			<div className="grid gap-3 @[500px]:grid-cols-[minmax(0,1fr)_10rem] @[760px]:grid-cols-[minmax(0,1fr)_10rem_minmax(0,1fr)] @[760px]:gap-5">
				<Setting label="默认模型" hint="未单独指定模型的成员会使用此模型。更改后，这些成员将随之切换。">
					<Select label="默认模型" className="w-full" title={modelTitle(selected)} value={selected?.value ?? ''} disabled={busy || !available.length}
						placeholder={available.length ? '请选择模型' : options.length ? '暂无可用模型' : '请先添加模型'}
						options={selected?.provider.apiKey.undecryptable ? [selected, ...available] : available}
						onChange={value => {
							const item = options.find(option => option.value === value);
							if (item) void update({ defaultModel: item.ref });
						}} />
				</Setting>
				<Setting label="默认思考强度" hint="仅用于未指定思考强度的成员。不指定时，由供应商决定。">
					<Select label="默认思考强度" className="w-full" value={list.defaultReasoning ?? ''} disabled={busy}
						onChange={value => void update({ defaultReasoning: value || null })}
						options={efforts} />
				</Setting>
				<div className="min-w-0 @[500px]:col-span-2 @[760px]:col-span-1">
					<Setting label={subLabel} hint="AI 创建下属时，未指定模型就使用此项。更改默认值不影响已有成员。留空时，AI 需要从你允许的模型中选择。">
						<Select label={subLabel} className="w-full" title={modelTitle(selectedSub)} value={selectedSub?.value ?? ''} disabled={busy || !authorized.length}
							options={[{ value: '', label: '不设置' }, ...authorized]} onChange={value => {
								const item = authorized.find(option => option.value === value);
								if (item || !value) void update({ defaultSubMemberModel: item?.ref ?? null });
							}} />
					</Setting>
				</div>
			</div>
			{!!options.length && !selected && <p className="mt-2 text-xs text-warning">请设置有效的默认模型，否则未指定模型的成员将无法运行。</p>}
			{selected?.provider.apiKey.undecryptable && <p className="mt-2 text-xs text-warning">当前默认模型不可用，请重新填写供应商的 key 或选择其他模型。</p>}
			{!!options.length && !authorized.length && <p className="mt-2 text-xs text-fg-2">要设置下属默认模型，请先在下方为一个可用的模型开启「可为下属选用」。</p>}
			{selectedSub?.provider.apiKey.undecryptable &&
				<p className="mt-2 text-xs text-warning">当前下属默认模型不可用，请重新填写供应商的 key 或选择其他模型。</p>}
			{error && <div role="alert" className="mt-2 text-xs text-danger">保存失败：{error}</div>}
			<GlobalCompactionModel current={list.compactionModel} available={available} followers={followers} />
		</section>
	);
}

/** 第一次开启时等待用户选择，不替用户选模型或供应商。 */
function GlobalCompactionModel({ current, available, followers }: {
	current: IModelList['compactionModel']; available: Option[]; followers: readonly IMember[];
}) {
	const save = useSaveModels();
	const [choosing, setChoosing] = useState(false);
	const [draftEffort, setDraftEffort] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const enabled = current?.enabled || choosing;
	const selected = available.find(item => matchesModel(current, item.ref));
	const effort = choosing ? draftEffort : current?.reasoning ?? '';
	const change = async (ref: IModelRef | undefined, reasoning: string, on: boolean) => {
		setError(undefined);
		if (!ref) {
			setChoosing(on);
			setDraftEffort(on ? reasoning : '');
			return;
		}
		const { provider, model } = ref;
		setBusy(true);
		try {
			await save(input => ({ ...input, compactionModel: { enabled: on, provider, model, ...(reasoning && { reasoning }) } }));
			setChoosing(false);
			setDraftEffort('');
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	const toggle = (on: boolean) => void change(on ? selected?.ref : current, effort, on);
	const label = '上下文整理使用专用模型';
	return (
		<div className="mt-4 border-t border-line py-3.5">
			<div className="flex items-center justify-between gap-3">
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<span className="flex items-center gap-1.5 text-[13px] font-medium">{label}
						<HelpTip label={label}>仅影响选择「跟随全局设置」的成员。关闭时使用各自的对话模型。{!followers.length && '目前没有成员跟随全局设置。'}</HelpTip>
					</span>
					{followers.length > 0 && <span className="flex items-center gap-1 text-xs text-fg-2">{followers.length} 位成员跟随<HelpTip label="跟随全局设置的成员">{followers.map(member => member.name).join('、')}</HelpTip></span>}
				</div>
				<Switch label={label} checked={enabled} disabled={busy || !enabled && !available.length} onChange={toggle} />
			</div>
			{enabled && <div className="mt-3 space-y-2">
				<div className="flex max-w-xl flex-wrap gap-2">
					<Select label="专用压缩模型" className="min-w-[min(12rem,100%)] flex-1" placeholder="请选择整理模型"
						title={modelTitle(selected)} value={selected?.value ?? ''} disabled={busy || !available.length} options={available}
						onChange={value => void change(available.find(item => item.value === value)?.ref, effort, true)} />
					<Select label="压缩思考强度" value={effort} disabled={busy} className="w-32 shrink-0"
						options={efforts.map(item => ({ ...item, label: `思考：${item.label}` }))}
						onChange={value => void change(selected?.ref, value, true)} />
				</div>
				{!current?.enabled && <div className="text-xs text-warning">选择整理模型后才会保存并启用。</div>}
				{current && !selected && <div className="break-all text-xs text-danger">整理模型「{current.provider} / {current.model}」不可用，请重新选择或检查供应商配置。</div>}
				<p className="text-xs leading-5 text-fg-2">整理涉及的历史、成员设定、长期记忆和工具结果会发给所选供应商。更换模型可能无法复用对话缓存，较小的窗口可能增加分段请求次数。</p>
			</div>}
			{error && <div role="alert" className="mt-1 text-xs text-danger">保存失败：{error}</div>}
		</div>
	);
}
