import { CircleAlert, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useCustomTools, useModels } from '../api/directory.ts';
import { useMembers } from '../api/queries.ts';
import type { IModelEntry, IModelList, IModelRef, IMember } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { BackLink } from '../ui/BackLink.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmDialog, Dialog, Field, INPUT_CLASS } from '../ui/Dialog.tsx';
import { Switch } from '../ui/Switch.tsx';
import { UsedBy } from '../ui/UsedBy.tsx';
import { apiEndpoint } from '../../../src/models/endpoint.ts';
import { forgetModelTests } from './ModelTest.tsx';
import { ModelCatalogDialog } from './ModelCatalogDialog.tsx';
import { applyChanges, collectChanges, initialFields, type ModelDraft } from './modelCatalog.ts';
import { ModelLimit } from './ModelLimit.tsx';
import { ModelDefaults } from './ModelDefaults.tsx';
import { ModelProviders } from './ModelProviders.tsx';
import { updateProvider, type ModelsInput as IModelsInput, type ProviderView as IProviderView } from './modelPage.ts';
import { useSaveModels } from './useSaveModels.ts';
import { suggestProviderId } from './providerId.ts';
import { SettingsPage } from './SettingsPage.tsx';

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
	const save = useSaveModels();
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
			<div className="mb-5 flex items-center justify-between">
				<h1 className="text-xl font-semibold">模型</h1>
				{list && !list.error && <Button variant="primary" onClick={() => setDialog({ kind: 'newProvider' })}><Plus size={15} />新建供应商</Button>}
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
				<div className="@container space-y-6">
					<ModelDefaults list={list} followers={followers} />
					<ModelProviders list={list} members={active} onDialog={setDialog} onDelete={confirmDelete} />
				</div>
			)}
			{dialog?.kind === 'newProvider' && <ProviderDialog onClose={close} />}
			{dialog?.kind === 'editProvider' && dialogProvider && <ProviderDialog provider={dialogProvider} onClose={close} />}
			{dialog?.kind === 'addModels' && dialogProvider && (
				<ModelCatalogDialog provider={dialogProvider} onClose={close}
					defaultSubModel={isSubMemberDefault(dialogProvider.id) ? list?.defaultSubMemberModel?.model : undefined}
					onSave={changes => save(input => updateProvider(input, dialogProvider.id, item => ({
						...item, models: applyChanges(item.models, changes),
					})))} />
			)}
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

/** 编辑模型：显示名、上下文长度、输出上限、视觉、自主分配权限。 */
function ModelDialog({ provider, entry, isSubMemberDefault, onClose }: {
	provider: IProviderView; entry: IModelEntry; isSubMemberDefault: boolean; onClose: () => void;
}) {
	const save = useSaveModels();
	const action = useAction(onClose);
	const [original] = useState({ model: entry.model, local: entry });
	const [draft, setDraft] = useState<ModelDraft>({});
	const patch = (changes: ModelDraft) => {
		action.fail(undefined);
		setDraft(previous => ({ ...previous, ...changes }));
	};
	const { displayName, contextWindow, maxOutputTokens, vision, allowMemberAllocation } = { ...initialFields(original), ...draft };
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const { changes, errors } = collectChanges([original], new Map([[entry.model, draft]]));
		if (errors.size) return;
		if (!changes.edit.size) return onClose();
		action.run(() => save(input => updateProvider(input, provider.id, item => ({
			...item, models: applyChanges(item.models, changes),
		}))));
	};
	return (
		<Dialog open onOpenChange={open => !open && !action.busy && onClose()} title={`编辑模型「${entry.model}」`} width="w-[480px]">
			<form onSubmit={submit} className="space-y-4" inert={action.busy}>
				<Field label="显示名" optional>
					<input value={displayName} onChange={event => patch({ displayName: event.target.value })} placeholder={entry.model} className={INPUT_CLASS} />
				</Field>
				<div className="grid gap-4 min-[500px]:grid-cols-2">
					<ModelLimit field="contextWindow" value={contextWindow} onChange={contextWindow => patch({ contextWindow })} />
					<ModelLimit field="maxOutputTokens" value={maxOutputTokens} onChange={maxOutputTokens => patch({ maxOutputTokens })} />
				</div>
				<div className="flex items-center gap-4">
					<div className="min-w-0 flex-1">
						<div className="text-[13px] font-medium">启用视觉</div>
						<div className="text-xs text-fg-3">开启后图片将发送给模型；关闭时仅告知模型存在图片。</div>
					</div>
					<Switch checked={vision} label="启用视觉" onChange={vision => patch({ vision })} />
				</div>
				<div className="flex items-center gap-4">
					<div className="min-w-0 flex-1">
						<div className="text-[13px] font-medium">可为下属选用</div>
						<div className="text-xs text-fg-3">允许 AI 为直属下属选择此模型。关闭不影响已有成员，也不限制你手动选择。</div>
						{isSubMemberDefault && !allowMemberAllocation && <div className="mt-1 text-xs text-warning">保存后会清除「新建下属成员的默认模型」。</div>}
					</div>
					<Switch checked={allowMemberAllocation} label="可为下属选用" onChange={allowMemberAllocation => patch({ allowMemberAllocation })} />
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

/** 对话框里的保存：进行中、出错，成功后关闭。 */
function useAction(onDone: () => void) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	return {
		busy,
		error,
		fail: setError,
		run: (task: () => Promise<void>) => {
			setBusy(true);
			setError(undefined);
			task().then(onDone, caught => setError(errorMessage(caught))).finally(() => setBusy(false));
		},
	};
}
