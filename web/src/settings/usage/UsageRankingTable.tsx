import { memo, useMemo, useState } from 'react';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { Link } from 'react-router';
import type { IMember, IUsageGroup, IUsageSummary, IUsageTotals } from '../../api/types.ts';
import { formatPercent } from '../../lib/format.ts';
import { Avatar } from '../../ui/Avatar.tsx';
import { MemberNote } from '../../ui/MemberNote.tsx';
import { cacheFacts } from '../../lib/cacheUsage.ts';
import { hitRate, tokenShare, usageValue } from './helpers.ts';

type SortKey = 'requests' | 'inputTokens' | 'cachedTokens' | 'outputTokens';
type SortDirection = 'asc' | 'desc';

/** 数值列和表头共用宽度（卡片够宽、表头能和第一列的名字排成一行时才用），保证两处对齐；缓存列还要放命中率。 */
const COLUMNS: readonly { readonly key: SortKey; readonly label: string; readonly width: string; readonly hint: string }[] = [
	{ key: 'requests', label: '成功请求', width: '@[27rem]:w-[4.5rem]', hint: '按成功请求次数排序' },
	{ key: 'inputTokens', label: '输入', width: '@[27rem]:w-14', hint: '按输入 token 数排序' },
	{ key: 'cachedTokens', label: '缓存', width: '@[27rem]:w-[6.5rem]', hint: '按命中缓存的 token 数排序' },
	{ key: 'outputTokens', label: '输出', width: '@[27rem]:w-14', hint: '按输出 token 数排序' },
];

/** 排行表：按模型或按成员，保留点表头排序，桌面表体限高，手机上直接展开。 */
export const UsageRankingTable = memo(function UsageRankingTable({ title, label, unit, kind, groups, totals, members }: {
	readonly title: string;
	/** 窄卡片里第一列表头的名字（「模型」「成员」），宽卡片里用 title。 */
	readonly label: string;
	readonly unit: string;
	readonly kind: 'model' | 'member';
	readonly groups: readonly IUsageGroup[];
	readonly totals: IUsageSummary;
	readonly members?: readonly IMember[];
}) {
	const [sort, setSort] = useState<{ key: SortKey; direction: SortDirection }>({ key: 'inputTokens', direction: 'desc' });
	const sorted = useMemo(() => {
		// 后端返回时已经按输入从多到少排好，默认顺序直接用；点了别的列才重排。
		if (sort.key === 'inputTokens' && sort.direction === 'desc') return groups;
		return [...groups].sort((left, right) => {
			const difference = left[sort.key] - right[sort.key];
			if (difference !== 0) return sort.direction === 'asc' ? difference : -difference;
			return left.key.localeCompare(right.key);
		});
	}, [groups, sort]);
	const sortBy = (key: SortKey) => setSort(current => current.key === key
		? { key, direction: current.direction === 'desc' ? 'asc' : 'desc' }
		: { key, direction: 'desc' });
	const memberById = useMemo(() => kind === 'member' ? new Map((members ?? []).map(member => [member.memberId, member])) : undefined, [kind, members]);

	return (
		<section className="@container min-w-0 rounded-xl border border-line bg-raised shadow-xs">
			{/* 只有一行表头：标题和数量就是第一列的表头，排序表头和下面的数值列对齐。窄卡片里数量只写「N个」。
			    第一列不收缩、不折行：放不下时让排序表头整体换到下一行，而不是把「18个」拆成两行。 */}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-pane px-4 py-1.5 text-xs text-usage-aux">
				<div className="shrink-0 whitespace-nowrap">
					<h2 className="inline text-[13px] font-semibold text-fg">
						<span className="@[32rem]:hidden">{label}</span>
						<span className="@max-[32rem]:hidden">{title}</span>
					</h2>
					<span className="ml-1.5 @[32rem]:hidden">{groups.length}个</span>
					<span className="ml-2 @max-[32rem]:hidden">共 {groups.length} {unit}</span>
				</div>
				{groups.length > 0 && (
					<div className="ml-auto flex flex-wrap items-center justify-end gap-x-2">
						{COLUMNS.map(column => <SortHeader key={column.key} column={column} sort={sort} onSort={sortBy} />)}
					</div>
				)}
			</div>
			{groups.length === 0 ? (
				<div className="px-4 py-6 text-center text-[13px] text-fg-3">这段时间还没有成功请求。</div>
			) : (
				<div className="max-h-[24rem] overflow-y-auto @max-[48rem]/page:max-h-none @max-[48rem]/page:overflow-visible">
					{sorted.map(group => (
							<div key={group.key} className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-4 py-1.5 text-[13px] hover:bg-hover">
								<div className="min-w-0 flex-1 @max-[32rem]:w-full">
									<div className="flex min-w-0 items-center gap-1.5">
										{kind === 'member'
											? <MemberName group={group} member={group.memberId ? memberById?.get(group.memberId) : undefined} />
											: <ModelName group={group} />}
									</div>
									<ShareBar group={group} totals={totals} />
								</div>
								<div className="grid w-full grid-cols-2 gap-x-4 gap-y-1 tabular-nums text-fg-2 @[21.5rem]:flex @[32rem]:w-auto @[21.5rem]:flex-wrap @[21.5rem]:items-center @[21.5rem]:justify-end @[21.5rem]:gap-2">
									<span className="whitespace-nowrap @[21.5rem]:w-[4.5rem] @[21.5rem]:text-right" title={`${group.requests.toLocaleString()} 次成功请求`}>{group.requests.toLocaleString()} 次</span>
									<span className="@[21.5rem]:w-14 @[21.5rem]:text-right" title={group.inputReports ? `输入 ${usageValue(group.inputTokens, group.inputReports, group.requests, true)}` : undefined}>{usageValue(group.inputTokens, group.inputReports, group.requests)}</span>
									<span className="whitespace-nowrap @[21.5rem]:w-[6.5rem] @[21.5rem]:text-right" title={cacheTitle(group)}>
										{usageValue(group.cachedTokens, group.cachedReports, group.requests)}
										{hitRate(group) !== null && <span className="text-usage-aux"> · {formatPercent(hitRate(group)!)}</span>}
									</span>
									<span className="@[21.5rem]:w-14 @[21.5rem]:text-right" title={group.outputReports ? `输出 ${usageValue(group.outputTokens, group.outputReports, group.requests, true)}` : undefined}>{usageValue(group.outputTokens, group.outputReports, group.requests)}</span>
								</div>
							</div>
						))}
				</div>
			)}
		</section>
	);
});

function cacheTitle(group: IUsageGroup): string | undefined {
	const lines = cacheFacts(group, group.requests).map(([name, value]) => `${name} ${value}`);
	if (!lines.length && group.cachedReports) lines.push(`其中命中缓存 ${usageValue(group.cachedTokens, group.cachedReports, group.requests, true)}`);
	const rate = hitRate(group);
	if (rate !== null) lines.push(`命中率 ${formatPercent(rate)}`);
	return lines.join('\n') || undefined;
}

function ShareBar({ group, totals }: { readonly group: IUsageGroup; readonly totals: Pick<IUsageTotals, 'inputTokens' | 'outputTokens'> }) {
	const share = tokenShare(group, totals);
	if (share <= 0) return null;
	return (
		<div className="mt-1 h-1 overflow-hidden rounded-full bg-selected" title={`占总 Token ${formatPercent(share)}`}>
			<div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, share * 100)}%` }} />
		</div>
	);
}

function SortHeader({ column, sort, onSort }: {
	readonly column: (typeof COLUMNS)[number];
	readonly sort: { readonly key: SortKey; readonly direction: SortDirection };
	readonly onSort: (key: SortKey) => void;
}) {
	const active = sort.key === column.key;
	const Icon = active ? sort.direction === 'desc' ? ArrowDown : ArrowUp : ArrowUpDown;
	const direction = active ? sort.direction === 'desc' ? '降序' : '升序' : '未排序';
	return (
		<button
			type="button"
			title={column.hint}
			aria-label={`${column.hint}，当前${direction}`}
			onClick={() => onSort(column.key)}
			className={clsx('flex min-h-9 min-w-0 shrink-0 cursor-pointer items-center gap-1 @[27rem]:justify-end', column.width, active ? 'text-fg' : 'text-usage-aux hover:text-fg-2')}
		>
			<span className="whitespace-nowrap">{column.label}</span>
			<Icon size={12} className={active ? 'text-accent' : undefined} />
		</button>
	);
}

function ModelName({ group }: { readonly group: IUsageGroup }) {
	return (
		<>
			<span className="min-w-0 truncate font-mono text-[12px]" title={group.model ?? group.key}>{group.model ?? group.key}</span>
			{group.provider && <span className="tag shrink-0">{group.provider}</span>}
		</>
	);
}

function MemberName({ group, member }: { readonly group: IUsageGroup; readonly member: IMember | undefined }) {
	const memberId = group.memberId ?? '';
	const name = member?.name;
	if (!memberId) return <span className="min-w-0 truncate">{name ?? '—'}</span>;
	return (
		<>
			{member && <Avatar member={member} size={20} />}
			<Link to={`/members/${memberId}`} className="min-w-0 truncate hover:underline" title={name ?? memberId}>{name ?? memberId}</Link>
			{/* 名字右边本来就空着：备注占掉这段空白，已删除的标签靠在这一行的最右端，数值列之前。 */}
			<MemberNote member={member} className="flex-1" />
			{member && (member.deletedAt !== null || member.purged) && <span className="tag ml-auto">已删除</span>}
		</>
	);
}
