import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { CircleAlert, KeyRound, Pencil, Plus, Trash2, UserRound } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api/client.ts';
import { useCustomTools, useModels } from '../api/directory.ts';
import { queryKeys } from '../api/keys.ts';
import { useMembers } from '../api/queries.ts';
import type { IModelEntry, IModelList, IModelRef, IMember, IUpstreamModel } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { ModelSelects } from '../members/ModelSelects.tsx';
import { REASONING_LABELS } from '../members/aiForm.ts';
import { BackLink } from '../ui/BackLink.tsx';
import { Button, IconButton } from '../ui/Button.tsx';
import { CheckMark } from '../ui/Checkbox.tsx';
import { ConfirmDialog, Dialog, Field, INPUT_CLASS } from '../ui/Dialog.tsx';
import { Select } from '../ui/Select.tsx';
import { Switch } from '../ui/Switch.tsx';
import { UsedBy } from '../ui/UsedBy.tsx';
import { apiEndpoint } from '../../../src/models/endpoint.ts';
import { forgetModelTests, modelKey, ModelTestButton, ModelTestStatus, useModelTestResult } from './ModelTest.tsx';
import { suggestProviderId } from './providerId.ts';
import { SettingsPage } from './SettingsPage.tsx';

type IProviderView = IModelList['providers'][number];
type IModelInput = Omit<IModelEntry, 'allowMemberAllocation'> & { readonly allowMemberAllocation?: boolean };
type IProviderInput = Omit<IProviderView, 'apiKey' | 'models'> & { readonly apiKey?: string; readonly models: readonly IModelInput[] };
/** 写回 models.json 的内容。供应商不带 apiKey 时运行时沿用原来的 key。 */
interface IModelsInput {
	readonly compactionModel?: IModelList['compactionModel'];
	readonly defaultModel: IModelRef | undefined;
	/** null 清除；不提交时由运行时保留或清理失效的选择。 */
	readonly defaultSubMemberModel?: IModelRef | null;
	/** null 表示不指定默认思考强度；不给时运行时保留原来的设置。 */
	readonly defaultReasoning?: string | null;
	readonly providers: readonly IProviderInput[];
}

const PROVIDER_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

type DialogState =
	| { readonly kind: 'newProvider' }
	| { readonly kind: 'editProvider' | 'deleteProvider' | 'addModels'; readonly providerId: string }
	| { readonly kind: 'editModel' | 'deleteModel'; readonly providerId: string; readonly model: string }
	| { readonly kind: 'notice'; readonly text: string };

/** 模型设置：默认模型、供应商和它们的模型。每个操作立即保存。 */
export function ModelsSettings() {
	const models = useModels();
	const members = useMembers();
	const customTools = useCustomTools();
	const [dialog, setDialog] = useState<DialogState>();
	// models.json 也可能在别处改过，打开页面时重新读一次。
	const { refetch } = models;
	useEffect(() => void refetch(), [refetch]);

	const list = models.data;
	const close = () => setDialog(undefined);
	const active = (members.data ?? []).filter(member => member.type === 'ai' && !member.deleted);
	const users = (providerId: string, model?: string) => active.filter(member =>
		member.model?.provider === providerId && (model === undefined || member.model.model === model));
	const followers = active.filter(member => member.compactionModel?.mode === 'global');
	const selectedForCompaction = (provider: string, model?: string) => {
		const matches = (ref: IModelRef | undefined) => ref?.provider === provider && (model === undefined || ref.model === model);
		const dedicated = active.filter(member => member.compactionModel?.mode === 'custom' && matches(member.compactionModel));
		return { dedicated, global: matches(list?.compactionModel) ? list?.compactionModel : undefined };
	};
	const usingModel = (providerId: string, model: string) => {
		const { dedicated, global } = selectedForCompaction(providerId, model);
		return [...new Set([...users(providerId, model), ...dedicated, ...global?.enabled ? followers : []])];
	};
	const confirmDelete = (providerId: string, model?: string) => {
		if (isDefault(providerId, model)) return setDialog({ kind: 'notice', text: model === undefined
			? '默认模型属于该供应商，请先更换默认模型再删除。' : '该模型为默认模型，请先更换默认模型再删除。' });
		if (selectedForCompaction(providerId, model).global?.enabled) {
			return setDialog({ kind: 'notice', text: '全局压缩模型正在使用此项，请先更换压缩模型或关闭「上下文整理使用专用模型」。' });
		}
		setDialog(model === undefined ? { kind: 'deleteProvider', providerId } : { kind: 'deleteModel', providerId, model });
	};
	/** 配置里选了这个供应商的自定义工具。 */
	const customToolsUsing = (providerId: string) => {
		const names = (customTools.data?.tools ?? []).filter(tool => Object.values(tool.values).some(value => value.type === 'service' && value.provider === providerId)).map(tool => tool.name);
		return names.length > 0 ? `自定义工具 ${names.join('、')} 的配置使用了该供应商，删除后需重新选择。` : undefined;
	};
	const dialogProvider = dialog && 'providerId' in dialog ? list?.providers.find(item => item.id === dialog.providerId) : undefined;
	const dialogModel = dialog?.kind === 'editModel' ? dialogProvider?.models.find(model => model.model === dialog.model) : undefined;
	const isDefault = (providerId: string, model?: string) =>
		list?.defaultModel?.provider === providerId && (model === undefined || list.defaultModel.model === model);
	const isSubMemberDefault = (providerId: string, model?: string) =>
		list?.defaultSubMemberModel?.provider === providerId && (model === undefined || list.defaultSubMemberModel.model === model);

	return (
		<SettingsPage wide>
			<BackLink to="/settings" label="设置" />
			<div className="mb-4 flex items-center justify-between">
				<h1 className="text-xl font-semibold">模型</h1>
				{list && !list.error && <Button onClick={() => setDialog({ kind: 'newProvider' })}><Plus size={15} />新建供应商</Button>}
			</div>
			{models.isPending && <div className="text-center text-[13px] text-fg-3">正在加载…</div>}
			{models.isError && <div className="text-[13px] text-danger">加载失败：{models.error.message}</div>}
			{list?.error && (
				<div className="rounded-xl bg-danger-soft px-4 py-3 text-[13px] text-danger">
					<div className="flex items-center gap-1.5 font-medium"><CircleAlert size={14} />模型配置有误，请先修正数据目录中的 models.json，再在此处修改</div>
					<div className="mt-1 break-all">{list.error}</div>
					<Button className="mt-3" onClick={() => void refetch()}>重新读取</Button>
				</div>
			)}
			{list && !list.error && (
				<div className="space-y-3">
					<DefaultModel list={list} />
					<DefaultSubMemberModel list={list} />
					{list.providers.length === 0 && (
						<div className="rounded-xl border border-line bg-raised px-4 py-6 text-center text-[13px] text-fg-3">暂无供应商。请新建供应商，填写地址和 key 后再添加模型。</div>
					)}
					{list.providers.map(item => (
						<ProviderCard
							key={item.id}
							provider={item}
							defaultModel={list.defaultModel}
							users={model => usingModel(item.id, model)}
							onDialog={setDialog}
							onDeleteProvider={() => confirmDelete(item.id)}
							onDeleteModel={model => confirmDelete(item.id, model)}
						/>
					))}
					<GlobalCompactionModel list={list} followers={followers} />
				</div>
			)}
			{dialog?.kind === 'newProvider' && <ProviderDialog onClose={close} />}
			{dialog?.kind === 'editProvider' && dialogProvider && <ProviderDialog provider={dialogProvider} onClose={close} />}
			{dialog?.kind === 'addModels' && dialogProvider && <AddModelsDialog provider={dialogProvider} onClose={close} />}
			{dialogProvider && dialogModel && <ModelDialog provider={dialogProvider} entry={dialogModel}
				isSubMemberDefault={isSubMemberDefault(dialogProvider.id, dialogModel.model)} onClose={close} />}
			{dialog?.kind === 'deleteProvider' && (
				<DeleteDialog
					title={`删除供应商「${dialogProvider?.name ?? dialog.providerId}」？`}
					users={users(dialog.providerId)}
					compaction={selectedForCompaction(dialog.providerId)}
					isSubMemberDefault={isSubMemberDefault(dialog.providerId)}
					usedText="该供应商的模型将一并删除，正在使用这些模型的成员将运行失败。"
					unusedText="该供应商的模型将一并删除。"
					note={customToolsUsing(dialog.providerId)}
					change={input => ({ ...input, providers: input.providers.filter(item => item.id !== dialog.providerId) })}
					onClose={close}
				/>
			)}
			{dialog?.kind === 'deleteModel' && (
				<DeleteDialog
					title={`删除模型「${dialog.model}」？`}
					users={users(dialog.providerId, dialog.model)}
					compaction={selectedForCompaction(dialog.providerId, dialog.model)}
					isSubMemberDefault={isSubMemberDefault(dialog.providerId, dialog.model)}
					usedText="删除后，正在使用该模型的成员将运行失败。"
					unusedText="删除后成员将无法再选用该模型。"
					change={input => updateProvider(input, dialog.providerId, item => ({ ...item, models: item.models.filter(model => model.model !== dialog.model) }))}
					onClose={close}
				/>
			)}
			{dialog?.kind === 'notice' && (
				<Dialog open onOpenChange={open => !open && close()} title="不能删除">
					<div className="text-[13px] text-fg-2">{dialog.text}</div>
					<div className="mt-5 flex justify-end"><Button onClick={close}>关闭</Button></div>
				</Dialog>
			)}
		</SettingsPage>
	);
}

/** 第一次打开时先等待用户选择，不替用户选模型或供应商。 */
function GlobalCompactionModel({ list, followers }: { list: IModelList; followers: readonly IMember[] }) {
	const save = useSaveModels();
	const [choosing, setChoosing] = useState(false);
	const [draftEffort, setDraftEffort] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const current = list.compactionModel;
	const enabled = current?.enabled || choosing;
	const available = list.providers.some(provider => provider.models.length > 0);
	const provider = list.providers.find(item => item.id === current?.provider);
	const entry = provider?.models.find(item => item.model === current?.model);
	const effort = current?.reasoning ?? draftEffort;
	const change = async (modelValue: string, reasoning: string, enabled: boolean) => {
		setError(undefined);
		if (!modelValue) {
			setChoosing(enabled);
			setDraftEffort(enabled ? reasoning : '');
			return;
		}
		const [provider, model] = modelValue.split('\n') as [string, string];
		setBusy(true);
		try {
			await save(input => ({ ...input, compactionModel: { enabled, provider, model, ...(reasoning ? { reasoning } : {}) } }));
			setChoosing(false);
			setDraftEffort('');
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	const selected = current ? modelKey(current) : '';
	// 手改文件后上次保留的模型可能已经被删除，仍允许展开重新选择。
	const toggle = (on: boolean) => {
		if (on && current && !entry) setChoosing(true);
		else void change(selected, effort, on);
	};
	return (
		<section className="rounded-xl border border-line bg-raised px-4 py-3">
			<div className="flex items-center justify-between gap-3">
				<h2 className="text-[13px] font-semibold">上下文整理使用专用模型</h2>
				<Switch label="上下文整理使用专用模型" checked={enabled} disabled={busy || !enabled && !available}
					onChange={toggle} />
			</div>
			<div className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs leading-5 text-fg-3">
				<span>仅影响选择「跟随全局设置」的成员。关闭后，这些成员将使用各自的对话模型。</span>
				{followers.length === 0 ? <span>尚无成员跟随全局设置。</span> : (
					<details className="min-w-0">
						<summary className="cursor-pointer text-accent">{followers.length} 位成员跟随全局设置</summary>
						<div className="break-words text-fg-2">{followers.map(member => member.name).join('、')}</div>
					</details>
				)}
			</div>
			{!available && <p className="mt-1 text-xs text-fg-3">请先添加模型。</p>}
			{enabled && <div className="mt-3 space-y-2">
				<div className="max-w-lg">
					<ModelSelects compaction model={selected} reasoning={effort} disabled={busy}
						onModel={value => void change(value, effort, true)} onReasoning={value => void change(selected, value, true)} />
				</div>
				{!current?.enabled && <div className="text-xs text-warning">选择压缩模型后才会保存并启用。</div>}
				{current && (!entry || provider?.apiKey.undecryptable) && <div className="text-xs text-danger">压缩模型不可用，请重新选择或检查供应商配置。</div>}
				<p className="text-xs leading-5 text-fg-3">整理涉及的历史、成员设定、长期记忆和工具结果会发给所选供应商。更换模型可能无法复用对话缓存，较小的窗口可能增加分段请求次数。</p>
			</div>}
			{error && <div role="alert" className="mt-1 text-xs text-danger">保存失败：{error}</div>}
		</section>
	);
}

/** 默认模型和默认思考强度：两行，各自的下拉框和一句说明。 */
function DefaultModel({ list }: { list: IModelList }) {
	const save = useSaveModels();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const current = list.defaultModel ? modelKey(list.defaultModel) : '';
	const options = list.providers.flatMap(provider => provider.models.map(model => ({ provider, model })));
	const choose = async (value: string) => {
		const [provider, model] = value.split('\n') as [string, string];
		setBusy(true);
		setError(undefined);
		try {
			await save(input => ({ ...input, defaultModel: { provider, model } }));
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	const chooseReasoning = async (value: string) => {
		setBusy(true);
		setError(undefined);
		try {
			await save(input => ({ ...input, defaultReasoning: value || null }));
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	return (
		<section className="space-y-1.5 rounded-xl border border-line bg-raised px-4 py-2.5">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
				<h2 className="text-[13px] font-semibold">默认模型</h2>
				{options.length === 0
					? <span className="text-[13px] text-fg-3">请先添加模型</span>
					: (
						<Select
							label="默认模型"
							value={current}
							disabled={busy}
							onChange={value => void choose(value)}
							className="w-64 max-w-full"
							options={[
								...!current ? [{ value: '', label: '未设置' }] : [],
								...list.providers.filter(provider => provider.models.length > 0).map(provider => ({
									group: provider.name,
									options: provider.models.map(model => ({ value: modelKey({ provider: provider.id, model: model.model }), label: model.displayName })),
								})),
							]}
						/>
					)}
				<span className="text-xs text-fg-3">供未指定模型的成员使用</span>
			</div>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
				<h2 className="text-[13px] font-semibold">默认思考强度</h2>
				<Select
					label="默认思考强度"
					value={list.defaultReasoning ?? ''}
					disabled={busy}
					onChange={value => void chooseReasoning(value)}
					className="w-32 max-w-full"
					options={[
						{ value: '', label: '不指定' },
						...Object.entries(REASONING_LABELS).map(([effort, label]) => ({ value: effort, label })),
					]}
				/>
				<span className="text-xs text-fg-3">供未指定思考强度的成员使用</span>
			</div>
			{options.length > 0 && !current && <div className="text-[13px] text-warning">尚未设置默认模型，未指定模型的成员将运行失败。</div>}
			{error && <div className="text-[13px] text-danger">保存失败：{error}</div>}
		</section>
	);
}

function DefaultSubMemberModel({ list }: { list: IModelList }) {
	const save = useSaveModels();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const selected = list.defaultSubMemberModel;
	const options = list.providers.flatMap(provider => provider.models.flatMap(entry => {
		const ref: IModelRef = { provider: provider.id, model: entry.model };
		const isSelected = selected?.provider === ref.provider && selected.model === ref.model;
		return entry.allowMemberAllocation && entry.model === entry.model.trim() && (!provider.apiKey.undecryptable || isSelected)
			? [{ ref, value: modelKey(ref), label: `${entry.model} · ${provider.id}` }] : [];
	}));
	const choose = async (value: string) => {
		const option = options.find(item => item.value === value);
		if (value && !option) return;
		setBusy(true);
		setError(undefined);
		try {
			await save(input => ({ ...input, defaultSubMemberModel: option?.ref ?? null }));
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	const label = '新建下属成员的默认模型';
	return (
		<section className="space-y-1.5 rounded-xl border border-line bg-raised px-4 py-2.5">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
				<h2 className="text-[13px] font-semibold">{label}</h2>
				<Select label={label} value={selected ? modelKey(selected) : ''} disabled={busy || options.length === 0}
					onChange={value => void choose(value)} className="w-64 max-w-full"
					options={[{ value: '', label: '不设置' }, ...options]} />
			</div>
			<p className="text-xs leading-5 text-fg-3">仅用于成员通过 sub_members 新建下属时省略模型的情况；所选模型会写入下属配置，不随此设置变化。不设置时，成员必须显式选用获授权的模型。</p>
			{options.length === 0 && <p className="text-xs text-fg-3">请先编辑一个可用的模型，开启「允许成员自主分配」。</p>}
			{selected && list.providers.some(provider => provider.id === selected.provider && provider.apiKey.undecryptable) &&
				<p className="text-xs text-warning">当前下属默认模型不可用，请重新填写供应商的 key 或选择其他模型。</p>}
			{error && <div role="alert" className="text-xs text-danger">保存失败：{error}</div>}
		</section>
	);
}

/** 一个供应商：头部一行（名字、标识、地址、key 和操作），下面每个模型一行。 */
function ProviderCard({ provider, defaultModel, users, onDialog, onDeleteProvider, onDeleteModel }: {
	provider: IProviderView;
	defaultModel: IModelRef | undefined;
	users: (model: string) => IMember[];
	onDialog: (dialog: DialogState) => void;
	onDeleteProvider: () => void;
	onDeleteModel: (model: string) => void;
}) {
	const providerId = provider.id;
	const key = provider.apiKey;
	return (
		<section className="rounded-xl border border-line bg-raised">
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-line py-1.5 pl-4 pr-1.5">
				<h2 className="truncate text-sm font-semibold">{provider.name}</h2>
				{provider.name !== providerId && (
					<span className="shrink-0 rounded bg-selected px-1.5 font-mono text-[11px] leading-4 text-fg-2" title="标识，成员通过它引用该供应商">{providerId}</span>
				)}
				<span className="min-w-32 flex-1 basis-40 truncate font-mono text-xs text-fg-3" title={provider.baseUrl}>{provider.baseUrl}</span>
				<span
					className={clsx('flex shrink-0 items-center gap-1 font-mono text-xs', key.undecryptable ? 'text-danger' : 'text-fg-3')}
					title={key.undecryptable ? 'key 已加密保存，但无法用当前数据目录的密钥解密，须重新填写' : 'key 已配置'}
				>
					<KeyRound size={12} />{key.undecryptable ? 'key 须重新填写' : key.preview || '已配置'}
				</span>
				<div className="ml-auto flex shrink-0 items-center">
					<Button className="mr-1" onClick={() => onDialog({ kind: 'addModels', providerId })}><Plus size={14} />添加模型</Button>
					<IconButton label="编辑供应商" onClick={() => onDialog({ kind: 'editProvider', providerId })}><Pencil size={15} /></IconButton>
					<IconButton label="删除供应商" className="hover:text-danger" onClick={onDeleteProvider}><Trash2 size={15} /></IconButton>
				</div>
			</div>
			<div className="divide-y divide-line">
				{provider.models.length === 0 && <div className="px-4 py-2 text-[13px] text-fg-3">暂无模型</div>}
				{provider.models.map(model => (
					<ModelRow
						key={model.model}
						providerId={providerId}
						model={model}
						isDefault={defaultModel?.provider === providerId && defaultModel.model === model.model}
						using={users(model.model)}
						onEdit={() => onDialog({ kind: 'editModel', providerId, model: model.model })}
						onDelete={() => onDeleteModel(model.model)}
					/>
				))}
			</div>
		</section>
	);
}

/** 一个模型一行：名字、测试结果、在用的成员数、视觉、上下文，最后是测试、编辑、删除；测试失败时原因写在下面一行。 */
function ModelRow({ providerId, model, isDefault, using, onEdit, onDelete }: {
	providerId: string;
	model: IModelEntry;
	isDefault: boolean;
	using: IMember[];
	onEdit: () => void;
	onDelete: () => void;
}) {
	const ref = { provider: providerId, model: model.model };
	const tested = useModelTestResult(ref);
	return (
		<div>
			<div className="flex items-center gap-3 py-0.5 pl-4 pr-1.5 text-[13px]">
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<span className="truncate">{model.displayName}</span>
					{model.displayName !== model.model && <span className="hidden truncate font-mono text-xs text-fg-3 sm:inline">{model.model}</span>}
					{isDefault && <span className="shrink-0 rounded bg-accent-soft px-1.5 text-[11px] leading-4 text-accent">默认</span>}
					{model.allowMemberAllocation && <span className="shrink-0 rounded bg-selected px-1.5 text-[11px] leading-4 text-fg-2" title="允许成员自主分配">可分配</span>}
				</div>
				{tested && <ModelTestStatus result={tested} className="hidden sm:inline" />}
				<span className="flex w-8 shrink-0 items-center justify-end gap-0.5 text-xs text-fg-2" title={using.length > 0 ? `正在使用：${using.map(member => member.name).join('、')}` : undefined}>
					{using.length > 0 && <><UserRound size={12} />{using.length}</>}
				</span>
				<span className="w-7 shrink-0 text-right text-xs text-fg-2" title={model.vision ? '图片将发送给模型' : undefined}>{model.vision ? '视觉' : ''}</span>
				<span
					className={clsx('w-10 shrink-0 text-right text-xs tabular-nums', model.contextWindow ? 'text-fg-2' : 'text-fg-3')}
					title={model.contextWindow ? `上下文 ${model.contextWindow} token` : '未填写上下文长度，按 128k 计算'}
				>
					{model.contextWindow ? contextSize(model.contextWindow) : '128k'}
				</span>
				<div className="flex shrink-0 items-center">
					<ModelTestButton model={ref} />
					<IconButton label="编辑模型" onClick={onEdit}><Pencil size={14} /></IconButton>
					<IconButton label="删除模型" className="hover:text-danger" onClick={onDelete}><Trash2 size={14} /></IconButton>
				</div>
			</div>
			{/* 不能用的原因写在下面一行；窄屏时结果也写在这里，免得挤掉模型名。 */}
			{tested && (
				<div className={clsx('flex flex-wrap gap-x-2 pb-1.5 pl-4 pr-3 text-xs', tested.ok && 'sm:hidden')}>
					<ModelTestStatus result={tested} className="sm:hidden" />
					{!tested.ok && <span className="min-w-0 break-all text-danger">{tested.error}</span>}
				</div>
			)}
		</div>
	);
}

/** 新建或编辑供应商。新建时标识按地址自动填，可以改；名字选填，不填和标识一样。编辑时 key 不填就保持原来的。 */
function ProviderDialog({ provider, onClose }: { provider?: IProviderView | undefined; onClose: () => void }) {
	const models = useModels();
	const save = useSaveModels();
	const action = useAction(onClose);
	const [name, setName] = useState(provider && provider.name !== provider.id ? provider.name : '');
	const [id, setId] = useState(provider?.id ?? '');
	const [idEdited, setIdEdited] = useState(false);
	const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? '');
	// 打开「完整地址」后，地址原样使用，不再按 OpenAI 的约定补 /v1、/responses。
	const [complete, setComplete] = useState(provider?.endpointMode === 'exact');
	const [apiKey, setApiKey] = useState('');
	const changeUrl = (value: string) => {
		setBaseUrl(value);
		if (!provider && !idEdited) setId(suggestProviderId(value, new Set(models.data?.providers.map(item => item.id) ?? [])));
	};
	/** 输入框下面显示的实际请求地址：还填得不像地址时不显示。 */
	const endpointPreview = (() => {
		const url = baseUrl.trim().replace(/\/+$/, '');
		if (!/^https?:\/\//.test(url)) return undefined;
		try {
			return apiEndpoint(url, complete ? 'exact' : 'auto');
		} catch {
			return undefined;
		}
	})();
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const trimmedId = id.trim();
		const url = baseUrl.trim().replace(/\/+$/, '');
		const key = apiKey.trim();
		if (!/^https?:\/\//.test(url)) return action.fail('地址须以 http:// 或 https:// 开头');
		if (/[?#]/.test(url)) return action.fail('地址里不要带 ? 或 #，那是查询和锚点，不属于接口地址');
		if (complete && endpointPreview === undefined) return action.fail('完整地址填得不对，检查一下有没有多余的空格或路径');
		if (!provider) {
			if (!key) return action.fail('请填写 key');
			if (!PROVIDER_ID.test(trimmedId)) return action.fail('标识只能包含小写字母、数字和横杠，例如 zhipu');
			if (models.data?.providers.some(item => item.id === trimmedId)) return action.fail(`已存在标识为 ${trimmedId} 的供应商`);
		}
		const displayName = name.trim() || (provider?.id ?? trimmedId);
		const endpointMode = complete ? 'exact' as const : 'auto' as const;
		action.run(async () => {
			await save(input => provider
				? updateProvider(input, provider.id, item => ({ ...item, name: displayName, baseUrl: url, endpointMode, ...(key ? { apiKey: key } : {}) }))
				: { ...input, providers: [...input.providers, { id: trimmedId, name: displayName, baseUrl: url, endpointMode, apiKey: key, models: [] }] });
			// 地址、key 可能改了，以前的测试结果不算数。
			if (provider) forgetModelTests(provider.id);
		});
	};
	return (
		<Dialog open onOpenChange={open => !open && onClose()} title={provider ? `编辑供应商「${provider.name}」` : '新建供应商'} width="w-[480px]">
			<form onSubmit={submit} className="space-y-4">
				<Field
					label="地址"
					aside={
						<span className="-my-2 flex items-center gap-1.5 py-2">
							<span className="text-xs text-fg-3">完整地址</span>
							<Switch checked={complete} label="完整地址：原样使用，不补 /v1 和 /responses" onChange={setComplete} />
						</span>
					}
					hint={
						<span>
							仅支持 OpenAI Responses 接口，Chat Completions、Anthropic Messages 等接口不能填。
							{endpointPreview
								? <span className="break-all">实际请求：<span className="font-mono">{endpointPreview}</span></span>
								: complete ? '填完整的请求地址，例如 https://api.example.com/v1/responses' : '不含 /v1'}
						</span>
					}
				>
					<input
						value={baseUrl}
						onChange={event => changeUrl(event.target.value)}
						placeholder={complete ? 'https://api.example.com/v1/responses' : 'https://api.example.com'}
						className={`${INPUT_CLASS} font-mono`}
					/>
				</Field>
				<Field label={provider ? '更换 key' : 'key'} hint={provider ? '留空则保持原 key' : undefined}>
					<input type="password" autoComplete="off" value={apiKey} onChange={event => setApiKey(event.target.value)} className={`${INPUT_CLASS} font-mono`} />
				</Field>
				{!provider && (
					<Field label="标识" hint="小写字母、数字和横杠；成员通过它引用，创建后不能修改">
						<input value={id} onChange={event => { setId(event.target.value); setIdEdited(true); }} className={`${INPUT_CLASS} font-mono`} />
					</Field>
				)}
				<Field label="名字" optional>
					<input value={name} onChange={event => setName(event.target.value)} placeholder={provider?.id ?? id.trim()} className={INPUT_CLASS} />
				</Field>
				{action.error && <div className="text-[13px] text-danger">{action.error}</div>}
				<div className="flex justify-end">
					<Button type="submit" variant="primary" disabled={action.busy}>{provider ? '保存' : '新建'}</Button>
				</div>
			</form>
		</Dialog>
	);
}

/**
 * 拉取模型列表失败时给人看的话：一句说清楚发生了什么、该去检查什么，原始报错留给「详情」。
 * 状态码在服务端写的报错里（「请求 … 失败（HTTP 503）：…」），按它分类。
 */
function describeUpstreamError(message: string): string {
	const status = Number(/HTTP (\d{3})/u.exec(message)?.[1]);
	if (status === 401 || status === 403) return `HTTP ${status}：key 被拒绝`;
	if (status === 404) return 'HTTP 404：地址不通，或供应商不支持列出模型';
	if (status > 0) return `HTTP ${status}`;
	return '连不上服务';
}

/** 添加模型：拉取供应商的模型列表，搜索、多选；列表里没有的（或者拉取失败时）输入模型名手动添加。 */
function AddModelsDialog({ provider, onClose }: { provider: IProviderView; onClose: () => void }) {
	const save = useSaveModels();
	const action = useAction(onClose);
	const upstream = useQuery({
		queryKey: queryKeys.upstreamModels(provider.id),
		queryFn: async () => (await api<{ models: IUpstreamModel[] }>('GET', `/v1/providers/${provider.id}/upstream-models`)).models,
		retry: false,
		gcTime: 0,
	});
	const [filter, setFilter] = useState('');
	const [selected, setSelected] = useState<string[]>([]);
	const [manual, setManual] = useState<string[]>([]);
	const query = filter.trim();
	const listed = upstream.data ?? [];
	const shown = listed.filter(model => model.model.toLowerCase().includes(query.toLowerCase()));
	const canAddManually = query !== '' && !listed.some(model => model.model === query)
		&& !provider.models.some(model => model.model === query) && !manual.includes(query);
	const toggle = (model: string) => setSelected(selected.includes(model) ? selected.filter(item => item !== model) : [...selected, model]);
	const addManually = () => {
		setManual([...manual, query]);
		setFilter('');
	};
	const count = selected.length + manual.length;
	const add = () => {
		const entries: IModelEntry[] = [
			...listed.filter(model => selected.includes(model.model)).map(model => ({
				model: model.model, displayName: model.model, contextWindow: model.contextWindow,
				// 上游列表不带输出上限，添加后可以在编辑对话框里填。
				maxOutputTokens: undefined, vision: model.vision ?? false, allowMemberAllocation: false,
			})),
			...manual.map(model => ({ model, displayName: model, contextWindow: undefined, maxOutputTokens: undefined, vision: false, allowMemberAllocation: false })),
		];
		action.run(() => save(input => updateProvider(input, provider.id, item => ({ ...item, models: [...item.models, ...entries] }))));
	};
	return (
		<Dialog open onOpenChange={open => !open && onClose()} title={`添加模型到「${provider.name}」`} width="w-[520px]">
			<input
				autoFocus
				value={filter}
				onChange={event => setFilter(event.target.value)}
				onKeyDown={event => {
					if (event.key === 'Enter' && canAddManually) {
						event.preventDefault();
						addManually();
					}
				}}
				placeholder={upstream.data ? `搜索 ${listed.length} 个模型，或输入模型名` : upstream.isError ? '输入模型名，回车添加' : '输入模型名'}
				className={`${INPUT_CLASS} font-mono`}
			/>
			<div className="mt-1.5 max-h-80 overflow-y-auto rounded-md border border-line">
				{manual.map(model => (
					<ModelOption key={`manual:${model}`} model={model} checked note="手动添加" onClick={() => setManual(manual.filter(item => item !== model))} />
				))}
				{upstream.isPending && <div className="px-3 py-3 text-center text-[13px] text-fg-3">正在拉取模型列表…</div>}
				{upstream.isError && (
					<div className="p-2">
						<div className="rounded-md border border-line bg-raised px-3 py-2.5">
							<div className="flex items-start gap-2">
								<CircleAlert size={16} className="mt-0.5 shrink-0 text-danger" />
								<div className="min-w-0 flex-1">
									<div className="text-[13px] font-medium text-fg">拿不到模型列表</div>
									<div className="mt-0.5 text-[13px] text-fg-2">{describeUpstreamError(upstream.error.message)}</div>
									<details className="mt-1.5">
										<summary className="w-fit cursor-pointer text-xs text-fg-3 hover:text-fg-2">详情</summary>
										<div className="mt-1 max-h-28 overflow-y-auto rounded bg-code px-2 py-1.5 font-mono text-[11px] leading-relaxed break-all text-fg-3">{upstream.error.message}</div>
									</details>
								</div>
								<Button className="h-7 shrink-0 px-2.5 text-xs" disabled={upstream.isFetching} onClick={() => void upstream.refetch()}>
									{upstream.isFetching ? '重试中…' : '重试'}
								</Button>
							</div>
						</div>
					</div>
				)}
				{upstream.data && shown.length === 0 && !canAddManually && <div className="px-3 py-3 text-center text-[13px] text-fg-3">未找到模型</div>}
				{shown.map(model => (
					<ModelOption
						key={model.model}
						model={model.model}
						checked={model.added || selected.includes(model.model)}
						disabled={model.added}
						note={model.added ? '已添加' : [model.contextWindow && contextSize(model.contextWindow), model.vision && '视觉'].filter(Boolean).join(' · ')}
						onClick={() => toggle(model.model)}
					/>
				))}
				{canAddManually && (
					<button type="button" onClick={addManually} className="flex w-full items-center gap-2 border-t border-line px-2.5 py-1.5 text-left text-[13px] text-accent hover:bg-hover">
						<Plus size={14} />手动添加「<span className="font-mono text-xs">{query}</span>」
					</button>
				)}
			</div>
			<div className="mt-2 text-xs text-fg-3">添加后可再编辑显示名、上下文长度和视觉。</div>
			{action.error && <div className="mt-2 text-[13px] text-danger">{action.error}</div>}
			<div className="mt-4 flex justify-end">
				<Button variant="primary" disabled={action.busy || count === 0} onClick={add}>添加{count > 0 ? ` ${count} 个` : ''}</Button>
			</div>
		</Dialog>
	);
}

function ModelOption({ model, checked, disabled, note, onClick }: { model: string; checked: boolean; disabled?: boolean; note: string; onClick: () => void }) {
	return (
		<button
			type="button"
			role="checkbox"
			aria-checked={checked}
			disabled={disabled}
			onClick={onClick}
			className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[13px] hover:bg-hover disabled:hover:bg-transparent"
		>
			<CheckMark checked={checked} disabled={disabled} />
			<span className="min-w-0 flex-1 truncate font-mono text-xs">{model}</span>
			<span className="shrink-0 text-xs text-fg-3">{note}</span>
		</button>
	);
}

/** 上下文长度的快捷值，按十进制，和供应商标的一致。 */
const CONTEXT_PRESETS: readonly [string, number][] = [['128k', 128_000], ['256k', 256_000], ['512k', 512_000], ['1M', 1_000_000]];
const OUTPUT_PRESETS: readonly [string, number][] = [['32k', 32_768], ['64k', 65_536]];

/** 数字字段旁边的快捷填入按钮。 */
function Presets({ value, presets, onPick }: { value: string; presets: readonly [string, number][]; onPick: (size: number) => void }) {
	return (
		<>
			{presets.map(([label, size]) => (
				<button
					key={label}
					type="button"
					title={`填入 ${size}`}
					onClick={() => onPick(size)}
					className={clsx(
						'h-6 rounded-full border px-2 text-xs',
						value.trim() === String(size) ? 'border-accent bg-accent-soft text-accent' : 'border-line text-fg-2 hover:border-line-strong hover:text-fg',
					)}
				>
					{label}
				</button>
			))}
		</>
	);
}

/** 编辑模型：显示名、上下文长度、输出上限、视觉、自主分配权限。 */
function ModelDialog({ provider, entry, isSubMemberDefault, onClose }: {
	provider: IProviderView; entry: IModelEntry; isSubMemberDefault: boolean; onClose: () => void;
}) {
	const save = useSaveModels();
	const action = useAction(onClose);
	const [displayName, setDisplayName] = useState(entry.displayName !== entry.model ? entry.displayName : '');
	const [contextWindow, setContextWindow] = useState(entry.contextWindow?.toString() ?? '');
	const [maxOutputTokens, setMaxOutputTokens] = useState(entry.maxOutputTokens?.toString() ?? '');
	const [vision, setVision] = useState(entry.vision);
	const [allocationOverride, setAllocationOverride] = useState<boolean>();
	const allowMemberAllocation = allocationOverride ?? entry.allowMemberAllocation ?? false;
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const size = contextWindow.trim();
		if (size && !/^[1-9]\d*$/.test(size)) return action.fail('上下文长度须为正整数（token 数），或留空');
		const output = maxOutputTokens.trim();
		if (output && !/^[1-9]\d*$/.test(output)) return action.fail('输出上限须为正整数（token 数），或留空');
		const next: IModelInput = {
			model: entry.model, displayName: displayName.trim() || entry.model,
			contextWindow: size ? Number(size) : undefined,
			maxOutputTokens: output ? Number(output) : undefined,
			vision,
			...(allocationOverride !== undefined && { allowMemberAllocation: allocationOverride }),
		};
		action.run(() => save(input => updateProvider(input, provider.id, item => ({
			...item, models: item.models.map(old => old.model === entry.model ? next : old),
		}))));
	};
	return (
		<Dialog open onOpenChange={open => !open && onClose()} title={`编辑模型「${entry.model}」`} width="w-[480px]">
			<form onSubmit={submit} className="space-y-4">
				<Field label="显示名" optional>
					<input value={displayName} onChange={event => setDisplayName(event.target.value)} placeholder={entry.model} className={INPUT_CLASS} />
				</Field>
				<Field
					label="上下文长度"
					hint="供应商标注的 token 数；留空按 128k 计算。接近上限时自动压缩。"
					aside={<Presets value={contextWindow} presets={CONTEXT_PRESETS} onPick={size => setContextWindow(String(size))} />}
				>
					<input value={contextWindow} inputMode="numeric" onChange={event => setContextWindow(event.target.value)} placeholder="128000" className={INPUT_CLASS} />
				</Field>
				<Field
					label="输出上限"
					hint="供应商标注的单次输出上限；留空则不传，按模型的默认值。"
					aside={<Presets value={maxOutputTokens} presets={OUTPUT_PRESETS} onPick={size => setMaxOutputTokens(String(size))} />}
				>
					<input value={maxOutputTokens} inputMode="numeric" onChange={event => setMaxOutputTokens(event.target.value)} placeholder="留空则不传" className={INPUT_CLASS} />
				</Field>
				<div className="flex items-center gap-4">
					<div className="min-w-0 flex-1">
						<div className="text-[13px] font-medium">视觉</div>
						<div className="text-xs text-fg-3">开启后图片将发送给模型；关闭时仅告知模型存在图片。</div>
					</div>
					<Switch checked={vision} label="视觉" onChange={setVision} />
				</div>
				<div className="flex items-center gap-4">
					<div className="min-w-0 flex-1">
						<div className="text-[13px] font-medium">允许成员自主分配</div>
						<div className="text-xs text-fg-3">仅授权成员通过 sub_members 将此供应商的这条模型分配给直属下属。关闭后不影响已使用此模型的成员或用户手动配置。</div>
						{isSubMemberDefault && !allowMemberAllocation && <div className="mt-1 text-xs text-warning">保存后会清除「新建下属成员的默认模型」。</div>}
					</div>
					<Switch checked={allowMemberAllocation} label="允许成员自主分配" onChange={setAllocationOverride} />
				</div>
				{action.error && <div className="text-[13px] text-danger">{action.error}</div>}
				<div className="flex justify-end">
					<Button type="submit" variant="primary" disabled={action.busy}>保存</Button>
				</div>
			</form>
		</Dialog>
	);
}

/** note：删除供应商时，选了它的自定义工具配置的说明。 */
function DeleteDialog({ title, users, compaction, isSubMemberDefault, usedText, unusedText, note, change, onClose }: {
	compaction: { dedicated: readonly IMember[]; global: IModelList['compactionModel'] };
	isSubMemberDefault: boolean;
	title: string;
	users: readonly IMember[];
	usedText: string;
	unusedText: string;
	note?: string | undefined;
	change: (input: IModelsInput) => IModelsInput;
	onClose: () => void;
}) {
	const save = useSaveModels();
	const action = useAction(onClose);
	const detail: ReactNode = (
		<>
			<p>{users.length > 0 ? usedText : unusedText}</p>
			{note && <p className="mt-2">{note}</p>}
			<UsedBy members={users} />
			{isSubMemberDefault && <p className="mt-2">将同时清除「新建下属成员的默认模型」，不会给现有成员自动换模型。</p>}
			{compaction.global && <p className="mt-2">将同时清除全局压缩模型关闭前保留的选择。</p>}
			{compaction.dedicated.length > 0 && (
				<div className="mt-2 break-words text-warning">
					以下成员的压缩模型将不可用，需要重新设置。不会自动切回对话模型。
					<div className="mt-1">{compaction.dedicated.map(member => member.name).join('、')}</div>
				</div>
			)}
		</>
	);
	return (
		<ConfirmDialog
			open
			onOpenChange={open => !open && onClose()}
			title={title}
			detail={detail}
			confirmLabel="删除"
			busy={action.busy}
			error={action.error}
			onConfirm={() => action.run(() => save(change))}
		/>
	);
}

/** 在最新的配置上改一处，整个写回。 */
function useSaveModels(): (change: (input: IModelsInput) => IModelsInput) => Promise<void> {
	const queryClient = useQueryClient();
	return async change => {
		const current = queryClient.getQueryData<IModelList>(queryKeys.models);
		if (!current || current.error) throw new Error('模型配置尚未读取');
		const input: IModelsInput = {
			defaultModel: current.defaultModel, defaultReasoning: current.defaultReasoning, compactionModel: current.compactionModel,
			// 不回传未修改的授权，由服务端沿用同一模型当前保存的值，避免无关保存覆盖撤权。
			providers: current.providers.map(({ apiKey: _, models, ...provider }) => ({
				...provider, models: models.map(({ allowMemberAllocation: _allocation, ...entry }) => entry),
			})),
		};
		queryClient.setQueryData(queryKeys.models, await api<IModelList>('PUT', '/v1/models', change(input)));
	};
}

/** 对话框里的保存：进行中、出错，成功后关闭。 */
function useAction(onDone: () => void) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	return {
		busy,
		error,
		fail: (message: string) => setError(message),
		run: (task: () => Promise<void>) => {
			setBusy(true);
			setError(undefined);
			task().then(onDone, caught => setError(errorMessage(caught))).finally(() => setBusy(false));
		},
	};
}

function updateProvider(input: IModelsInput, providerId: string, change: (provider: IProviderInput) => IProviderInput): IModelsInput {
	return { ...input, providers: input.providers.map(provider => provider.id === providerId ? change(provider) : provider) };
}

/** 上下文长度：200000 → 200k；按 1024 算的整数（131072、1048576）显示成 128k、1M。先按 1000 算，128000 也能被 1024 整除。 */
function contextSize(count: number): string {
	if (count % 1_000_000 === 0) return `${count / 1_000_000}M`;
	if (count % 1_048_576 === 0) return `${count / 1_048_576}M`;
	if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(1))}M`;
	if (count % 1000 === 0) return `${count / 1000}k`;
	if (count % 1024 === 0) return `${count / 1024}k`;
	return `${Number((count / 1000).toFixed(1))}k`;
}
