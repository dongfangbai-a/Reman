import * as Popover from '@radix-ui/react-popover';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Boxes, ChevronDown, CircleAlert, FileText, Image, LoaderCircle, Minus, Plus, RefreshCw, Search, SlidersHorizontal, TriangleAlert, Video, X } from 'lucide-react';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { api } from '../api/client.ts';
import { queryKeys } from '../api/keys.ts';
import type { IModelList, IUpstreamModel } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { formatTokens } from '../lib/format.ts';
import { Button, IconButton } from '../ui/Button.tsx';
import { CheckMark } from '../ui/Checkbox.tsx';
import { ConfirmDialog, Dialog, INPUT_CLASS } from '../ui/Dialog.tsx';
import { HelpTip } from '../ui/HelpTip.tsx';
import { Highlighted, keywords, matchesAll } from '../ui/SearchBox.tsx';
import { Switch } from '../ui/Switch.tsx';
import { catalogRows, collectChanges, contextSize, initialFields, limitError, limitLabels, type CatalogRow, type LimitKey, type ModelChanges, type ModelDraft, type ModelFields } from './modelCatalog.ts';
import { ModelLimit } from './ModelLimit.tsx';

const filters = ['全部', '未添加', '已添加', '支持视觉', '已选'] as const;
type Filter = typeof filters[number];
const columns = 'items-center gap-x-2 px-3 @[760px]:grid-cols-[minmax(0,1fr)_66px_70px_102px_76px_108px_32px]';
const allocationHint = '允许 AI 成员在创建或修改直属下属时为其选择此模型。关闭后不影响已有成员，也不限制你手动设置模型。';

/** 每个选中项持有自己的编辑草稿。筛选、搜索和展开行不改变选择，取消勾选即撤销这一行。 */
export function ModelCatalogDialog({ provider, defaultSubModel, onSave, onClose }: {
	provider: IModelList['providers'][number]; defaultSubModel?: string;
	onSave: (changes: ModelChanges) => Promise<void>; onClose: () => void;
}) {
	const upstream = useQuery({
		queryKey: queryKeys.upstreamModels(provider.id),
		queryFn: async ({ signal }) => (await api<{ models: IUpstreamModel[] }>('GET', `/v1/providers/${provider.id}/upstream-models`, undefined, undefined, signal)).models,
		retry: false, gcTime: 0, staleTime: Infinity,
	});
	const [query, setQuery] = useState('');
	const [filter, setFilter] = useState<Filter>('全部');
	const [selected, setSelected] = useState(() => new Map<string, ModelDraft>());
	const [manual, setManual] = useState<string[]>([]);
	const [expanded, setExpanded] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [discard, setDiscard] = useState(false);
	const scroll = useRef<HTMLDivElement>(null);
	// 固定打开时的基线：外部删除或新增不能在编辑过程中把旧行变为新行（反之亦然）。
	const [original] = useState(provider.models);
	const rows = useMemo(() => catalogRows(original, upstream.data ?? [], manual), [original, upstream.data, manual]);
	const words = useMemo(() => keywords(query), [query]);
	const search = rows.filter(row => matchesAll(`${row.model} ${row.local?.displayName ?? ''}`, words));
	const subsets = {
		全部: search, 未添加: search.filter(row => !row.local), 已添加: search.filter(row => row.local),
		支持视觉: search.filter(row => row.upstream?.vision), 已选: search.filter(row => selected.has(row.model)),
	};
	const shown = subsets[filter];
	const checked = shown.filter(row => selected.has(row.model)).length;
	const all = shown.length > 0 && checked === shown.length;
	const { changes, errors } = useMemo(() => collectChanges(rows, selected), [rows, selected]);
	const added = changes.add.length;
	const modified = changes.edit.size;
	const dirty = added + modified > 0 || errors.size > 0;
	const clearsDefault = defaultSubModel && changes.edit.get(defaultSubModel)?.allowMemberAllocation === false;
	const manualId = query.trim();
	const canAdd = manualId !== '' && !rows.some(row => row.model === manualId);
	const resetScroll = () => scroll.current?.scrollTo(0, 0);
	const apply = useCallback((ids: string[], patch: ModelDraft | null) => {
		setError(undefined);
		// 没有上游或本地记录的手动项是临时草稿，取消后不能被下一次全选带回来。
		if (!patch) setManual(current => current.length ? current.filter(model => !ids.includes(model)) : current);
		setSelected(previous => {
			const next = new Map(previous);
			for (const id of ids) {
				if (!patch) next.delete(id);
				else if (!next.has(id) || Object.keys(patch).length) next.set(id, { ...next.get(id), ...patch });
			}
			return next;
		});
	}, []);
	const toggleDetails = useCallback((model: string) => setExpanded(current => current === model ? undefined : model), []);
	const addManually = () => {
		if (!canAdd) return;
		setManual([manualId, ...manual]);
		apply([manualId], {});
		setExpanded(manualId);
		setQuery('');
		setFilter('全部');
		resetScroll();
	};
	const close = () => {
		if (busy) return;
		if (dirty) setDiscard(true);
		else onClose();
	};
	const save = async () => {
		if (busy || !dirty || errors.size) return;
		setBusy(true);
		setError(undefined);
		try {
			await onSave(changes);
			onClose();
		} catch (caught) {
			setError(errorMessage(caught));
			setBusy(false);
		}
	};
	const summary = [added && `新增 ${added} 个`, modified && `修改 ${modified} 个`].filter(Boolean).join('，');
	const footer = (
		<div className="border-t border-line px-5 py-3" inert={busy}>
			{clearsDefault && <p className="mb-2 break-all text-xs text-warning">关闭「{defaultSubModel}」的授权后，会清除新建下属成员的默认模型。</p>}
			{error && <div role="alert" className="mb-2 max-h-16 overflow-y-auto break-all text-[13px] text-danger">{error}</div>}
			{errors.size > 0 && <button className="mb-2 text-xs text-danger underline" onClick={() => {
				setQuery(''); setFilter('已选'); setExpanded(errors.keys().next().value);
				requestAnimationFrame(() => scroll.current?.querySelector<HTMLInputElement>('input[aria-invalid=true]')?.focus());
			}}>{errors.size} 个模型的长度设置有误，点击检查</button>}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				{selected.size > 0 ? <>
					<button type="button" className="text-[13px] font-medium text-accent" onClick={() => { setQuery(''); setFilter('已选'); resetScroll(); }}>已选 {selected.size} 个</button>
					<BatchOptions count={selected.size} hidden={selected.size - checked} onApply={patch => apply([...selected.keys()], patch)} />
					<span aria-live="polite" className="text-xs text-fg-2 max-[380px]:hidden">{summary || '尚未修改'}</span>
				</> : <span className="hidden text-[13px] text-fg-2 sm:block">勾选模型可批量设置，展开单行可调整显示名和长度。</span>}
				<div className="ml-auto flex gap-2">
					<Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
					<Button variant="primary" className="min-w-24" disabled={busy || !dirty || !!errors.size} onClick={save}>
						{busy ? '保存中…' : added && !modified ? `添加 ${added} 个模型` : '保存更改'}
					</Button>
				</div>
			</div>
		</div>
	);
	const title = <span className="flex items-center gap-2.5">
		<span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent"><Boxes size={19} /></span>
		<span className="shrink-0 text-base">添加与配置模型</span>
		<span className="max-w-[min(40vw,24rem)] truncate rounded-md bg-pane px-2 py-0.5 text-[13px] font-medium text-fg-2 max-sm:max-w-[calc(100vw-264px)]" title={provider.name}>{provider.name}</span>
	</span>;
	return (
		<Dialog open title={title} onOpenChange={open => !open && close()} width="w-[960px]" height="h-[min(85dvh,800px)]" footer={footer}>
			<div className="@container flex h-full min-h-48 flex-col" inert={busy}>
				<div className="flex items-center gap-2">
					<div className="relative min-w-0 flex-1">
						<Search className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-3" size={16} />
						<input aria-label="搜索或输入模型名" placeholder="搜索或手动输入模型名" className={`${INPUT_CLASS} h-10 rounded-lg pr-9 pl-9 text-sm`}
							value={query} onChange={event => { setQuery(event.target.value); resetScroll(); }}
							onKeyDown={event => {
								if (event.key === 'Enter' && !event.nativeEvent.isComposing && !search.length) addManually();
							}} />
						{query && <IconButton label="清空搜索" className="absolute top-1 right-1" onClick={() => { setQuery(''); resetScroll(); }}><X size={15} /></IconButton>}
					</div>
					{canAdd && <Button className="h-10 shrink-0" onClick={addManually} title={`手动添加「${manualId}」`}><Plus size={15} />手动添加</Button>}
				</div>
				<div className="my-3 flex shrink-0 flex-wrap justify-between gap-0.5 @[380px]:justify-start @[380px]:gap-1" role="group" aria-label="筛选模型">
					{filters.map(name => <button key={name} aria-pressed={filter === name} onClick={() => { setFilter(name); resetScroll(); }}
						className={clsx('flex items-center gap-1 rounded-md px-1 py-1.5 text-xs font-medium transition-colors @[300px]:px-2 @[380px]:gap-1.5 @[380px]:px-2.5 @[380px]:text-[13px]',
							filter === name ? 'bg-accent-soft text-accent' : 'text-fg-2 hover:bg-hover')}>
						{name}<span className="hidden text-xs tabular-nums opacity-80 @[380px]:inline">{subsets[name].length}</span>
					</button>)}
				</div>
				<div ref={scroll} className="composer-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border border-line [scroll-padding-top:44px]">
					<div className={clsx(columns, 'sticky top-0 z-10 flex min-h-10 justify-between border-b border-line bg-pane text-center text-xs font-medium text-fg-2 @[760px]:grid')}>
						<button role="checkbox" aria-label="全选当前筛选结果" aria-checked={all || (checked ? 'mixed' : false)} disabled={!shown.length}
							title={all ? '取消勾选并撤销当前结果的修改' : '全选当前筛选结果'} className="flex h-9 items-center gap-2.5" onClick={() => apply(shown.map(row => row.model), all ? null : {})}>
							{checked && !all ? <Minus size={16} className="rounded bg-accent text-on-accent" /> : <CheckMark checked={all} />}
							<span className="hidden @[760px]:inline">模型名称</span><span className="hidden font-normal text-fg-3 @[760px]:inline">{all ? '取消全选' : '全选'}</span><span className="@[760px]:hidden">全选当前结果</span>
						</button>
						<div className="hidden @[760px]:contents">
							<span>上下文</span><span title="上游声明的最大输出量，不会自动设为请求上限">最大输出</span>
							<span className="flex items-center justify-center gap-1">支持的输入<HelpTip label="支持的输入">这里显示供应商声明的输入能力。视频和 PDF 不代表 Reman 会直接发送原文件。</HelpTip></span>
							<span className="flex items-center justify-center gap-1">启用视觉<HelpTip label="启用视觉">开启后会向模型发送图片。新增模型按上游声明预填，已有模型保留你的设置。</HelpTip></span>
							<span className="flex items-center justify-center gap-1">可为下属选用<HelpTip label="可为下属选用">{allocationHint}</HelpTip></span>
							<span className="sr-only">配置详情</span>
						</div>
						<span className="@[760px]:hidden">{shown.length} 个模型</span>
					</div>
					{upstream.isPending && <div className="flex items-center justify-center gap-2 py-6 text-[13px] text-fg-2"><LoaderCircle size={15} className="animate-spin" />正在获取模型列表…</div>}
					{upstream.isError && <div className="m-2 flex items-start gap-2 rounded-md bg-pane p-3 text-[13px]">
						<CircleAlert size={16} className="mt-0.5 shrink-0 text-warning" />
						<div className="min-w-0 flex-1">获取模型列表失败：{describeUpstreamError(upstream.error.message)}。仍可手动添加或编辑已有模型。
							<details className="mt-1 text-xs text-fg-2"><summary className="w-fit cursor-pointer">详情</summary><div className="max-h-24 overflow-y-auto break-all">{upstream.error.message}</div></details>
						</div>
						<Button onClick={() => void upstream.refetch()} disabled={upstream.isFetching}><RefreshCw size={13} />重试</Button>
					</div>}
					{!shown.length && !upstream.isPending && <div className="flex flex-col items-center gap-3 px-4 py-10 text-center text-[13px] text-fg-2">
						<Search size={22} className="text-fg-3" />
						{canAdd && !search.length ? <><span className="max-w-full break-all">找不到「{manualId}」</span><Button onClick={addManually}><Plus size={14} />添加到待选列表</Button></>
							: search.length ? <><span>当前筛选下没有模型</span><Button onClick={() => setFilter('全部')}>查看全部</Button></>
								: '输入完整模型名即可手动添加'}
					</div>}
					{shown.map(row => <ModelRow key={row.model} row={row} words={words} draft={selected.get(row.model)} changed={changes.edit.has(row.model)}
						expanded={expanded === row.model} onExpand={toggleDetails} apply={apply} />)}
				</div>
			</div>
			{discard && <ConfirmDialog open title="放弃未保存的更改？" detail={summary || '已编辑的模型配置将不会保存。'} cancelLabel="继续编辑" confirmLabel="放弃更改"
				onConfirm={onClose} onOpenChange={open => !open && setDiscard(false)} />}
		</Dialog>
	);
}

const ModelRow = memo(function ModelRow({ row, draft, changed, expanded, words, onExpand, apply }: {
	row: CatalogRow; draft?: ModelDraft; changed: boolean; expanded: boolean; words: string[];
	onExpand: (model: string) => void; apply: (ids: string[], patch: ModelDraft | null) => void;
}) {
	const { model, upstream, local } = row;
	const onChange = (patch: ModelDraft | null) => apply([model], patch);
	const fields = { ...initialFields(row), ...draft };
	const warning = fields.vision && upstream?.vision === false;
	const error = limitError('contextWindow', fields.contextWindow) || limitError('maxOutputTokens', fields.maxOutputTokens);
	const status = error ? '需修正' : changed ? '已修改' : local ? '已添加' : !upstream ? '手动' : undefined;
	return (
		<div className={clsx('border-b border-line last:border-b-0', draft ? 'bg-accent-soft' : 'hover:bg-hover')}>
			<div className={clsx(columns, 'grid min-h-12 grid-cols-[minmax(0,1fr)_32px] gap-y-2 py-2 text-xs @[570px]:grid-cols-[minmax(0,1fr)_auto_32px]')}>
				<button type="button" role="checkbox" aria-checked={!!draft} aria-label={model} title={model} onClick={() => onChange(draft ? null : {})}
					className="flex min-h-8 min-w-0 items-center gap-2.5 text-left" aria-description={draft ? '取消勾选将撤销本行修改，不删除已有模型' : undefined}>
					<CheckMark checked={!!draft} />
					<span className="min-w-0 flex-1">
						<span className="line-clamp-3 font-mono text-[13px] leading-[18px] [overflow-wrap:anywhere] @[570px]:line-clamp-2">
							{model.includes('/') && !words.length ? <><span className="text-fg-2">{model.slice(0, model.indexOf('/') + 1)}</span><wbr />{model.slice(model.indexOf('/') + 1)}</> : <Highlighted text={model} words={words} />}
						</span>
						{fields.displayName && <span className="block truncate text-xs text-fg-2"><Highlighted text={fields.displayName} words={words} /></span>}
					</span>
					{status && <span className={clsx('shrink-0 rounded px-1.5 py-0.5 text-[11px]', error ? 'bg-danger-soft text-danger' : changed ? 'bg-raised text-accent' : 'bg-selected text-fg-2')}>{status}</span>}
				</button>
				<div className="col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-center text-fg-2 tabular-nums @[570px]:col-span-1 @[570px]:row-start-2 @[760px]:contents">
					<Size label="上下文" value={upstream?.contextWindow} format={contextSize} />
					<Size label="最大输出" value={upstream?.maxOutputTokens} format={formatTokens} />
					<Modalities upstream={upstream} />
				</div>
				<div className="col-span-2 flex flex-wrap items-center justify-between gap-2 text-fg-2 @[570px]:col-span-1 @[570px]:row-span-2 @[570px]:gap-4 @[760px]:contents">
					<div className="flex items-center justify-center gap-1.5" title={warning ? '上游未列出图片输入，发送图片可能失败' : '开启后会将图片发送给模型'}>
						<span className="@[760px]:hidden">启用视觉</span>
						<Switch label={`${model} 启用视觉`} checked={fields.vision} onChange={vision => onChange({ vision })} />
						{warning && <TriangleAlert size={14} aria-label="上游未列出图片输入，发送图片可能失败" className="text-warning" />}
					</div>
					<div className="flex items-center justify-center gap-1.5" title={allocationHint}>
						<span className="@[760px]:hidden">可为下属选用</span>
						<Switch label={`${model} 允许为下属选用此模型`} checked={fields.allowMemberAllocation} onChange={allowMemberAllocation => onChange({ allowMemberAllocation })} />
					</div>
				</div>
				<IconButton label={`配置 ${model}`} aria-expanded={expanded} className="col-start-2 row-start-1 @[570px]:col-start-3 @[570px]:row-span-2 @[760px]:col-auto @[760px]:row-auto" onClick={() => onExpand(model)}>
					<ChevronDown size={16} className={clsx('transition-transform', expanded && 'rotate-180 text-accent')} />
				</IconButton>
			</div>
			{warning && (draft?.vision || expanded) && <p className="px-3 pb-2 text-xs text-warning">上游未列出图片输入，发送图片可能失败。</p>}
			{expanded && <Details levels={upstream?.reasoningLevels} fields={fields} onChange={onChange} />}
		</div>
	);
});

function Size({ label, value, format }: { label: string; value?: number; format: (value: number) => string }) {
	return <span title={value ? `上游${label}：${value.toLocaleString()} tokens` : `上游未声明${label}`}>
		<span className="@[760px]:hidden">{label} </span>{value ? format(value) : '—'}
	</span>;
}

const inputNames = new Map([['text', '文本'], ['image', '图片'], ['video', '视频'], ['pdf', 'PDF'], ['audio', '音频']]);

function Modalities({ upstream }: { upstream?: IUpstreamModel }) {
	const types = upstream?.inputModalities ?? [];
	const description = types.length ? `支持的输入：${types.map(name => inputNames.get(name) ?? name).join('、')}` : '供应商未声明输入能力';
	return (
		<span className="flex items-center justify-center gap-1">
			<span title={description} className={clsx('inline-flex items-center gap-1', upstream?.vision && 'rounded bg-success/10 px-1.5 py-0.5 text-success')}>
				{upstream?.vision === undefined ? '未声明' : upstream.vision ? <><Image size={13} />图片</>
					: types.length === 1 && types[0] === 'text' ? '仅文本' : '无图片'}
			</span>
			{types.includes('video') && <HelpTip label="视频输入" icon={<Video size={15} aria-hidden />}>供应商声明支持视频输入。</HelpTip>}
			{types.includes('pdf') && <HelpTip label="PDF 输入" icon={<FileText size={14} aria-hidden />}>供应商声明支持 PDF 输入。</HelpTip>}
		</span>
	);
}

// 稳定的 ref：仅展开时滚动，输入数字时不打断滚动或抢焦点。
function revealDetails(element: HTMLDivElement | null) {
	element?.scrollIntoView({ block: 'nearest' });
}

function Details({ levels, fields, onChange }: { levels?: readonly string[]; fields: ModelFields; onChange: (patch: ModelDraft) => void }) {
	return (
		<div ref={revealDetails} className="mx-3 mb-3 space-y-3 rounded-lg border border-line bg-raised p-3">
			<div className="grid gap-3 @[690px]:grid-cols-3">
				<label className="min-w-0 space-y-1.5 text-xs font-medium text-fg-2">
					<span className="block">显示名</span>
					<input className={`${INPUT_CLASS} text-fg`} placeholder="留空使用模型名" value={fields.displayName} onChange={event => onChange({ displayName: event.target.value })} />
				</label>
				<ModelLimit field="contextWindow" value={fields.contextWindow} onChange={contextWindow => onChange({ contextWindow })} />
				<ModelLimit field="maxOutputTokens" value={fields.maxOutputTokens} onChange={maxOutputTokens => onChange({ maxOutputTokens })} />
			</div>
			{!!levels?.length && (
				<div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-2">
					<span className="mr-1">支持的思考强度</span>
					{levels.map(level => <span key={level} className="max-w-full rounded bg-pane px-1.5 py-0.5 font-mono text-[11px] break-all">{level}</span>)}
				</div>
			)}
		</div>
	);
}

function BatchOptions({ count, hidden, onApply }: { count: number; hidden: number; onApply: (patch: ModelDraft) => void }) {
	const [open, setOpen] = useState(false);
	const [field, setField] = useState<LimitKey>();
	const [value, setValue] = useState('');
	const apply = (patch: ModelDraft) => { onApply(patch); setOpen(false); };
	return (
		<Popover.Root open={open} onOpenChange={next => { setOpen(next); setField(undefined); setValue(''); }}>
			<Popover.Trigger asChild><Button><SlidersHorizontal size={14} />批量设置<ChevronDown size={13} className={clsx('transition-transform', open && 'rotate-180')} /></Button></Popover.Trigger>
			<Popover.Portal>
				<Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} className="z-50 max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-2rem)] overflow-auto rounded-xl border border-line bg-raised p-3 shadow-xl">
					<div className="mb-2 text-xs text-fg-2">应用到已选的 {count} 个模型{hidden > 0 && <span className="text-warning">（含筛选外 {hidden} 个）</span>}</div>
					{field ? <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (!limitError(field, value)) apply({ [field]: value }); }}>
						<ModelLimit field={field} value={value} onChange={setValue} />
						<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => { setValue(''); setField(undefined); }}>返回</Button>
							<Button type="submit" variant="primary" disabled={!!limitError(field, value)}>{value.trim() ? '应用' : `清空${limitLabels[field]}`}</Button></div>
					</form> : <div className="space-y-2">
						<div className="grid grid-cols-2 gap-2"><Button onClick={() => apply({ vision: true })}>开启视觉</Button><Button onClick={() => apply({ vision: false })}>关闭视觉</Button></div>
						<div className="grid grid-cols-2 gap-2"><Button onClick={() => setField('contextWindow')}>上下文长度</Button><Button onClick={() => setField('maxOutputTokens')}>输出上限</Button></div>
						<div className="space-y-1 border-t border-line pt-2">
							<Button className="w-full justify-start" variant="ghost" onClick={() => apply({ allowMemberAllocation: true })}>允许为下属选用</Button>
							<Button className="w-full justify-start" variant="ghost" onClick={() => apply({ allowMemberAllocation: false })}>禁止为下属选用</Button>
						</div>
					</div>}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

function describeUpstreamError(message: string): string {
	const status = Number(/HTTP (\d{3})/u.exec(message)?.[1]);
	if (status === 401 || status === 403) return `HTTP ${status}：key 被拒绝`;
	if (status === 404) return 'HTTP 404：地址不通，或供应商不支持列出模型';
	if (status > 0) return `HTTP ${status}`;
	return '连不上服务';
}
