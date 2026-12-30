import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { ChevronDown, Ellipsis, KeyRound, Pencil, Plus, Server, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { IMember, IModelEntry, IModelList } from '../api/types.ts';
import { Button, IconButton } from '../ui/Button.tsx';
import { HelpTip } from '../ui/HelpTip.tsx';
import { MenuContent, MenuItem } from '../ui/Menu.tsx';
import { Highlighted, keywords, SearchBox } from '../ui/SearchBox.tsx';
import { matchingProviders, modelUsers, type ProviderView } from './modelPage.ts';
import { modelKey } from './ModelTest.tsx';
import { ModelRow, rowLayout } from './ModelRow.tsx';

const collapsedKey = 'reman:collapsed-model-providers';

function readCollapsed(): Set<string> {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(collapsedKey) ?? '[]');
		if (Array.isArray(stored)) return new Set(stored.filter(id => typeof id === 'string'));
	} catch { /* 不可用时仍允许本次折叠。 */ }
	return new Set();
}

type OpenDialog = (where: { kind: 'addModels' | 'editProvider'; providerId: string }
	| { kind: 'editModel'; providerId: string; model: string }) => void;

interface ProviderActions {
	list: IModelList;
	onDialog: OpenDialog;
	onDelete: (providerId: string, model?: string) => void;
}

export function ModelProviders({ members, ...props }: ProviderActions & { members: readonly IMember[] }) {
	const [query, setQuery] = useState('');
	const [collapsed, setCollapsed] = useState(readCollapsed);
	const words = keywords(query);
	const { list } = props;
	const results = matchingProviders(list.providers, words);
	const users = modelUsers(list, members);
	const count = results.reduce((total, item) => total + item.models.length, 0);
	const toggle = (id: string) => {
		const next = new Set(collapsed);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		setCollapsed(next);
		try { localStorage.setItem(collapsedKey, JSON.stringify([...next])); } catch { /* 存储不可用不影响本次操作。 */ }
	};
	if (!list.providers.length) return (
		<div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line-strong px-4 py-10 text-center text-[13px] text-fg-2">
			<Server size={23} className="text-fg-3" />暂无供应商，请先新建供应商再添加模型。
		</div>
	);
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-baseline gap-2.5">
					<h2 className="text-base font-semibold">供应商</h2>
					<span className="text-xs text-fg-2 tabular-nums" aria-live="polite">{words.length ? '找到 ' : ''}{results.length} 家 · {count} 个模型</span>
				</div>
				<div className="w-full @[470px]:w-64"><SearchBox placeholder="搜索供应商或模型" value={query} onChange={setQuery} /></div>
			</div>
			{!results.length && <div className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-line p-8 text-[13px] text-fg-2">
				没有匹配的供应商或模型<Button onClick={() => setQuery('')}>清空搜索</Button>
			</div>}
			{results.map(({ provider, models }) => <ProviderCard key={provider.id} {...props} provider={provider} models={models} words={words}
				users={users} collapsed={!words.length && collapsed.has(provider.id)} onToggle={() => toggle(provider.id)} />)}
		</div>
	);
}

function ProviderCard({ provider, models, words, collapsed, users, list, onDialog, onDelete, onToggle }: ProviderActions & {
	provider: ProviderView; models: readonly IModelEntry[]; words: string[]; collapsed: boolean; onToggle: () => void; users: Map<string, string[]>;
}) {
	const { id, name, apiKey } = provider;
	const details = (
		<span className="flex min-w-0 items-center gap-2 text-xs text-fg-2">
			<span className="truncate font-mono" title={provider.baseUrl}>{provider.baseUrl}</span>
			<span className={clsx('inline-flex shrink-0 items-center gap-1', apiKey.undecryptable && 'text-danger')}
				title={apiKey.undecryptable ? '无法解密已保存的密钥，请重新填写' : '已配置密钥'}>
				<KeyRound size={12} />{apiKey.undecryptable ? '须重新填写密钥' : apiKey.preview || '已配置'}
			</span>
		</span>
	);
	return (
		<section aria-label={name} className="rounded-xl border border-line bg-raised">
			<header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 @[570px]:pl-4">
				<div className="flex min-w-0 flex-1 basis-full items-center gap-2.5 @[570px]:basis-48">
					<button type="button" className="flex min-w-0 flex-1 items-center gap-2.5 text-left disabled:cursor-default" disabled={!!words.length}
						aria-label={`${collapsed ? '展开' : '收起'}供应商 ${name}`} aria-expanded={!collapsed} onClick={onToggle}>
						{!words.length && <ChevronDown size={16} className={clsx('shrink-0 text-fg-2 transition-transform', collapsed && '-rotate-90')} />}
						<span className="min-w-0 space-y-0.5">
							<span className="flex items-center gap-2">
								<span className="truncate font-semibold" title={name}><Highlighted text={name} words={words} /></span>
								{name !== id && <span className="max-w-[35%] shrink-0 truncate rounded bg-selected px-1.5 font-mono text-[11px] text-fg-2" title={id}><Highlighted text={id} words={words} /></span>}
								<span className="shrink-0 text-xs text-fg-2">{models.length !== provider.models.length ? `${models.length} / ` : ''}{provider.models.length} 个模型</span>
							</span>
							{details}
						</span>
					</button>
				</div>
				<div className="ml-auto flex items-center gap-0.5">
					<Button className="mr-1" onClick={() => onDialog({ kind: 'addModels', providerId: id })}><Plus size={14} />添加与配置</Button>
					<IconButton label="编辑供应商" onClick={() => onDialog({ kind: 'editProvider', providerId: id })}><Pencil size={15} /></IconButton>
					<DropdownMenu.Root>
						<DropdownMenu.Trigger asChild><IconButton label="更多供应商操作"><Ellipsis size={17} /></IconButton></DropdownMenu.Trigger>
						<MenuContent align="end"><MenuItem className="text-danger" onSelect={() => onDelete(id)}><Trash2 size={14} />删除供应商</MenuItem></MenuContent>
					</DropdownMenu.Root>
				</div>
			</header>
			{!collapsed && (models.length ? <>
				<div className={clsx(rowLayout, 'hidden min-h-9 border-y border-line bg-pane text-center text-xs font-medium text-fg-2 @[740px]:grid')}>
					<span className="text-left">模型名称</span><span>上下文</span>
					<span className="flex items-center justify-center gap-1">输出上限<HelpTip label="输出上限">本地设置的单次请求输出上限。默认表示不发送此参数，由供应商决定。</HelpTip></span>
					<span className="flex items-center justify-center gap-1">启用视觉<HelpTip label="启用视觉">开启后会将图片发送给模型，关闭时仅告知模型存在图片。</HelpTip></span>
					<span className="flex items-center justify-center gap-1">可为下属选用<HelpTip label="可为下属选用">允许 AI 成员在创建或修改直属下属时选择此模型。关闭不影响已有成员或你手动设置的模型。</HelpTip></span>
					<span>操作</span>
				</div>
				<div className="divide-y divide-line">
					{models.map(model => <ModelRow key={model.model} provider={provider} list={list} model={model} words={words}
						users={users.get(modelKey({ provider: id, model: model.model })) ?? []}
						onEdit={() => onDialog({ kind: 'editModel', providerId: id, model: model.model })} onDelete={() => onDelete(id, model.model)} />)}
				</div>
			</> : <div className="border-t border-line px-4 py-5 text-center text-[13px] text-fg-2">暂无模型，点击「添加与配置」选择或手动添加。</div>)}
		</section>
	);
}
