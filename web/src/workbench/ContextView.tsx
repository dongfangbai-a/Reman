import { useState } from 'react';
import clsx from 'clsx';
import { ChevronRight, Download, RotateCw, ScrollText } from 'lucide-react';
import { downloadBlob, markDownloaded, useDownloaded } from '../chat/downloads.ts';
import { useContextPreview } from '../api/member.ts';
import { useMembers } from '../api/queries.ts';
import type { ContextInputKind, IContextPreview, IContextPreviewItem } from '../api/types.ts';
import { formatTokens, fullTime, shortTime } from '../lib/format.ts';
import { CenteredMessage } from '../ui/CenteredMessage.tsx';
import { CodeScroll } from '../ui/CopyButton.tsx';
import { IconButton } from '../ui/Button.tsx';

/**
 * 工作台里的上下文预览：按正常请求前的逻辑拼出“现在会发给上游什么”，只读，不建请求、不调用上游。
 * 默认全部折叠；展开的一项可以很高，内容在固定高度里滚动、复制。
 */
export function ContextView({ memberId }: { memberId: string }) {
	const members = useMembers();
	const preview = useContextPreview(memberId, true);
	const member = members.data?.find(item => item.memberId === memberId);
	const data = preview.data;
	const memberName = data?.memberName || member?.name;
	const model = data && typeof data.params.model === 'string' ? data.params.model : '';
	// 点过下载的快照记在 sessionStorage 里（和附件同一个地方）：切走标签再回来还记得，重新拼过的快照按新的一份算。
	const downloadKey = data ? `context:${memberId}:${data.generatedAt}` : undefined;
	const downloaded = useDownloaded(downloadKey);
	return (
		// @container：下面的头部按这个容器的宽度决定显示多少（工作台可以拖窄）。
		<div className="@container flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-pane px-3 py-1.5 text-xs">
				<div className="flex min-w-0 flex-1 items-center gap-1.5 text-fg-2">
					<ScrollText size={14} className="shrink-0 text-fg-3" />
					<span className="shrink-0 font-medium text-fg">上下文预览</span>
					<span className="min-w-0 truncate">{memberName ? `· ${memberName}` : ''}</span>
					{data && (
						<>
							{/* 工作台最窄 360px（layout/panes.ts 的 WIDE_WIDTH.min）。这一行放不下时先保住合计和标注：
							    模型名挪到末尾、够宽才显示，时间最宽才显示，都收在 title 里。
							    阈值按实测定：模型名约 160px，360px 时留给这一行只有 170px；时间一出来多 77px，640 以下会挤掉标注。 */}
							<span className="min-w-0 truncate" title={`${model ? `${model}；` : ''}${calibrationNote(data)}；获取于 ${fullTime(data.generatedAt)}`}>
								· 约 {formatTokens(data.calibratedTokens)} token
								<span className="text-fg-3">（{CALIBRATION_LABELS[data.calibrationBasis]}）</span>
								{model && <span className="hidden text-fg-3 @min-[36rem]:inline"> · {model}</span>}
							</span>
							<span className="hidden shrink-0 text-fg-3 @min-[40rem]:inline" title={fullTime(data.generatedAt)}>· 获取于 {shortTime(data.generatedAt)}</span>
						</>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{preview.isFetching && <span className="mr-1 text-fg-3" role="status">正在拼上下文…</span>}
					<IconButton
						label={downloaded ? '已下载，再次下载上下文' : '下载上下文'}
						className={clsx('size-6', downloaded && 'text-fg-3')}
						onClick={() => {
							if (!data || !downloadKey) return;
							downloadContext(data);
							markDownloaded(downloadKey);
						}}
						disabled={!data}
					>
						<Download size={14} />
					</IconButton>
					<IconButton label="重新拼上下文" className="size-6" onClick={() => void preview.refetch()}>
						<RotateCw size={14} className={preview.isFetching ? 'animate-spin' : undefined} />
					</IconButton>
				</div>
			</div>
			<div className="min-h-0 flex-1 overflow-auto">
				{preview.isError && <CenteredMessage title="上下文预览加载失败" detail={preview.error.message} />}
				{preview.isPending && <CenteredMessage title="正在拼上下文" />}
				{data && (
					<div className="space-y-3 p-4">
						<ToolsSection tools={data.tools} tokens={data.toolsTokens} toolTokens={data.toolTokens} />
						<ParamsSection params={data.params} />
						<ItemsSection items={data.items} snapshotKey={data.generatedAt} />
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * 合计是怎么算出来的：标在数字后面，悬停时写清楚。两个「按上次请求」只差两个字，标签上分不出来，
 * 靠悬停：校准是按上次报告的实际 ÷ 估算折算之后的增减；记录是直接用上次报告的实际加新增的估算，不折算。
 */
const CALIBRATION_LABELS: Record<IContextPreview['calibrationBasis'], string> = {
	anchor: '按上次请求校准',
	record: '按上次请求',
	scaled: '按整理记录校准',
	estimate: '估算',
};

function calibrationNote(data: IContextPreview): string {
	const total = `各项估算合计约 ${formatTokens(data.totalTokens)} token`;
	if (data.calibrationBasis === 'anchor') return `按上次请求模型报告的实际输入校准（之后的增减按估算折算），约 ${formatTokens(data.calibratedTokens)} token，和成员页的上下文环同一个数；${total}`;
	if (data.calibrationBasis === 'record') return `没有可用的校准比值（运行时刚启动、换过模型，或上次报告的数字和估算对不上）：按库里上次请求报告的实际输入，加上之后新增内容的估算，约 ${formatTokens(data.calibratedTokens)} token；${total}`;
	if (data.calibrationBasis === 'scaled') return `根据最近一次整理记录中适用于当前对话模型的校准比值，折算当前上下文约 ${formatTokens(data.calibratedTokens)} token。使用专用模型整理时沿用整理前的对话比值。${total}`;
	return `没有可参照的实际输入，全部按估算，约 ${formatTokens(data.calibratedTokens)} token；${total}`;
}

function ItemsSection({ items, snapshotKey }: { items: readonly IContextPreviewItem[]; snapshotKey: number }) {
	const callNames = new Map<string, string>();
	return (
		<section>
			<h2 className="mb-2 flex items-baseline gap-2 text-[13px] font-medium">
				请求内容
				<span className="text-xs font-normal text-fg-3">按发给上游的顺序 · 共 {items.length} 项</span>
			</h2>
			<div className="space-y-1">
				{items.map((item, index) => {
					const row = describeItem(item, callNames);
					return (
						<PreviewRow
							key={`${snapshotKey}-${index}`}
							label={row.label}
							trailing={`${formatTokens(item.tokens)} token`}
							line={row.line}
							value={item.value}
						/>
					);
				})}
			</div>
		</section>
	);
}

function ToolsSection({ tools, tokens, toolTokens }: { tools: readonly { readonly name: string; readonly description?: string; readonly parameters?: unknown }[]; tokens: number; toolTokens: readonly number[] }) {
	const [open, setOpen] = useState(false);
	if (tools.length === 0) return null;
	return (
		<details className="group rounded-lg border border-line bg-raised [content-visibility:auto] [contain-intrinsic-size:auto_3rem]" onToggle={event => setOpen(event.currentTarget.open)}>
			<Summary label="工具列表" detail={`${tools.length} 个 · 约 ${formatTokens(tokens)} token`} />
			{open && (
				<div className="space-y-1 border-t border-line p-3">
					{tools.map((tool, index) => (
						<PreviewRow
							key={tool.name}
							label={tool.name}
							meta={tool.description?.split('\n')[0] ?? ''}
							trailing={toolTokens[index] === undefined ? undefined : `约 ${formatTokens(toolTokens[index])} token`}
							line="bg-series-5/45"
							value={tool}
						/>
					))}
				</div>
			)}
		</details>
	);
}

function ParamsSection({ params }: { params: Record<string, unknown> }) {
	const [open, setOpen] = useState(false);
	return (
		<details className="group rounded-lg border border-line bg-raised [content-visibility:auto] [contain-intrinsic-size:auto_3rem]" onToggle={event => setOpen(event.currentTarget.open)}>
			<Summary label="其他参数" detail={`${Object.keys(params).length} 项`} />
			{open && (
				<div className="border-t border-line p-3">
					<CodeScroll text={JSON.stringify(params, null, 2)} className="max-h-[60vh]" />
				</div>
			)}
		</details>
	);
}

/** 颜色按注意力层级：输入/私聊/群聊/输出最显眼，系统注入次之，工具更弱，思考最轻；工具和系统注入用不同色相区分。 */
const ROW_STYLE: Record<ContextInputKind, { readonly line: string }> = {
	developer: { line: 'bg-line-strong' },
	context: { line: 'bg-line-strong' },
	user_input: { line: 'bg-accent' },
	direct: { line: 'bg-source-in' },
	group: { line: 'bg-source-in' },
	external: { line: 'bg-line-strong' },
	output: { line: 'bg-source-out' },
	thinking: { line: 'bg-line' },
	call: { line: 'bg-series-5/45' },
	result: { line: 'bg-series-5/45' },
	group_event: { line: 'bg-series-7/50' },
	task_result: { line: 'bg-series-7/50' },
	terminal_event: { line: 'bg-series-7/50' },
	reminder: { line: 'bg-series-7/50' },
	change_notice: { line: 'bg-series-7/50' },
	plan: { line: 'bg-series-7/50' },
	summary: { line: 'bg-series-7/50' },
	omission: { line: 'bg-series-7/50' },
	number: { line: 'bg-line-strong' },
	other: { line: 'bg-line-strong' },
};

interface IRowDescription {
	readonly line: string;
	readonly label: string;
}

function describeItem(item: IContextPreviewItem, callNames: Map<string, string>): IRowDescription {
	const record = item.value as Record<string, unknown>;
	if (item.kind === 'call') callNames.set(String(record['call_id']), String(record['name']));
	return { ...(ROW_STYLE[item.kind] ?? ROW_STYLE.other), label: label(record, item.kind, callNames) };
}

function label(record: Record<string, unknown>, kind: ContextInputKind, callNames: ReadonlyMap<string, string>): string {
	switch (kind) {
		case 'call': return `工具调用 ${String(record['name'])}：${textOf({ content: record['arguments'] })}`;
		case 'result': {
			const name = callNames.get(String(record['call_id']));
			return `工具结果${name ? ` ${name}` : ''}：${textOf({ content: record['output'] })}`;
		}
		case 'thinking': return `思考：${textOf(record)}`;
		case 'output': return `输出：${textOf(record)}`;
		case 'developer': return `运行规则：${textOf(record)}`;
		case 'context': return `成员设定：${textOf(record)}`;
		case 'user_input':
		case 'direct':
		case 'group':
		case 'external': return textOf(record);
		case 'group_event': return `群聊变动：${textOf(record)}`;
		case 'task_result': return `后台任务：${textOf(record)}`;
		case 'terminal_event': return `终端事件：${textOf(record)}`;
		case 'reminder': return `定时：${textOf(record)}`;
		case 'change_notice': return `变动说明：${textOf(record)}`;
		case 'plan': return `计划：${textOf(record)}`;
		case 'summary': return `摘要：${textOf(record)}`;
		case 'omission': return `省略说明：${textOf(record)}`;
		case 'number': return textOf(record);
		default: return textOf(record);
	}
}

function textOf(record: Record<string, unknown>): string {
	return oneLine(rawTextOf(record));
}

/**
 * 一张图片在摘要里写什么。预览时图片内容已经换成占位（见 Resources.describe），image_url 里就是「[Image | image/png | 12.3 KB]」
 * 这样一段文字，直接用；外链（以及理论上才有的 data: 地址）只写「[图片]」，不把 base64 带到页面上。
 * 占位的格式由 resources.test.ts 钉住：新占位以「[Image |」开头，旧占位以「[图片」开头。
 */
function imageText(part: Record<string, unknown>): string {
	const url = part['image_url'];
	return typeof url === 'string' && (url.startsWith('[Image |') || url.startsWith('[图片')) ? url : '[图片]';
}

function rawTextOf(record: Record<string, unknown>, max = 1200): string {
	const content = record['content'] ?? record['summary'];
	if (typeof content === 'string') return content.slice(0, max);
	if (content === null || content === undefined) return '';
	if (!Array.isArray(content)) return (JSON.stringify(content) ?? '').slice(0, max);
	const parts: string[] = [];
	let used = 0;
	for (const part of content) {
		const text = typeof part === 'string' ? part : part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string'
			? String((part as Record<string, unknown>)['text'])
			: part && typeof part === 'object' && (part as Record<string, unknown>)['type'] === 'input_image' ? imageText(part as Record<string, unknown>) : '';
		if (!text) continue;
		const room = max - used;
		if (room <= 0) break;
		parts.push(text.length > room ? text.slice(0, room) : text);
		used += Math.min(text.length, room);
	}
	return parts.join('\n');
}

/** 单行摘要；只处理开头一段，避免对整段长文本做正则，超过 300 字由 CSS 决定省略。 */
function oneLine(text: string, max = 300): string {
	const head = text.length > max * 4 ? text.slice(0, max * 4) : text;
	const flat = head.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 一行默认折叠；展开后才生成完整内容，内容在一个有最大高度的滚动区里。 */
function PreviewRow({ label, meta, trailing, line, value }: { label: string; meta?: string; trailing?: string; line: string; value: unknown }) {
	const [open, setOpen] = useState(false);
	return (
		<details className="group overflow-hidden rounded-md border border-line bg-raised [content-visibility:auto] [contain-intrinsic-size:auto_3rem]" onToggle={event => setOpen(event.currentTarget.open)}>
			<summary className="flex cursor-pointer list-none items-stretch gap-2 pr-2.5 text-[13px] outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-accent">
				<span aria-hidden className={`w-0.5 shrink-0 ${line}`} />
				<span className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-3">
					<ChevronRight size={14} className="shrink-0 text-fg-3 transition-transform group-open:rotate-90" />
					<span className="min-w-0 flex-1">
						<span className="block truncate text-xs">{label}</span>
						{meta && <span className="mt-0.5 block truncate text-xs text-fg-3">{meta}</span>}
					</span>
					{trailing && <span className="w-20 shrink-0 text-right text-xs text-fg-3 tabular-nums">{trailing}</span>}
				</span>
			</summary>
			{open && (
				<div className="flex">
					<span aria-hidden className={`w-0.5 shrink-0 ${line}`} />
					<div className="min-w-0 flex-1 border-t border-line p-3">
						<CodeScroll text={formatValue(value)} className="max-h-[60vh] min-h-24" />
					</div>
				</div>
			)}
		</details>
	);
}

/** 保存接口返回的 preview 原值，不加入网页端的展示字段。 */
function downloadContext(data: IContextPreview): void {
	const blob = new Blob([JSON.stringify({ preview: data }, null, 2)], { type: 'application/json;charset=utf-8' });
	downloadBlob(`reman-context-${safeFileName(data.memberName || data.memberId)}-${fileTime(data.generatedAt)}.json`, blob);
}

function safeFileName(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'member';
}

function fileTime(at: number): string {
	return new Date(at).toISOString().replace(/[:.]/g, '-');
}

function Summary({ label, detail }: { label: string; detail: string }) {
	return (
		<summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[13px] outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-accent">
			<ChevronRight size={14} className="shrink-0 text-fg-3 transition-transform group-open:rotate-90" />
			<span className="font-medium">{label}</span>
			<span className="text-xs text-fg-3">{detail}</span>
		</summary>
	);
}

function formatValue(value: unknown): string {
	if (typeof value === 'string') return value;
	return JSON.stringify(value, null, 2) ?? '';
}
