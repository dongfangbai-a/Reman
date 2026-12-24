import * as Popover from '@radix-ui/react-popover';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Check, Eye, ScrollText, UserPlus, Users } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api/client.ts';
import { queryKeys } from '../api/keys.ts';
import { useMemberStates } from '../api/member.ts';
import type { IGroup, IMember, IMemberState, MemberStatus } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { fullTime } from '../lib/format.ts';
import { usePerspectiveEntry } from '../perspective/notifyHumans.ts';
import { usePerspective } from '../perspective/perspective.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { Button, IconButton } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { AiTag, MemberNote } from '../ui/MemberNote.tsx';
import { SelfName } from '../ui/SelfName.tsx';
import { STATUS_LABELS, StatusDot } from '../ui/StatusDot.tsx';
import { Switch } from '../ui/Switch.tsx';
import { AddMembersDialog } from './GroupSettings.tsx';

/**
 * 群聊顶部的成员入口：成员图标加总人数，点开是轻量成员浮层。
 * 成员行主体只展示，不承担导航；切换视角和打开时间线各有明确的图标按钮。
 */
export function GroupMembersPopover({ group, memberById, onOpenTimeline }: {
	group: IGroup;
	memberById: ReadonlyMap<string, IMember>;
	onOpenTimeline: (memberId: string) => void;
}) {
	const perspective = usePerspective();
	const states = useMemberStates();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const entry = usePerspectiveEntry();
	const [open, setOpen] = useState(false);
	const [dialog, setDialog] = useState<'add' | 'dissolve'>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const editable = !group.dissolved;
	const manage = editable && perspective.type === 'human' && group.ownerMemberId === perspective.memberId;
	const owner = memberById.get(group.ownerMemberId);
	const created = fullTime(group.createdAt).slice(0, 16);
	const memberships = [...group.members].sort((left, right) =>
		Number(right.memberId === group.ownerMemberId) - Number(left.memberId === group.ownerMemberId) || left.joinedAt - right.joinedAt);
	const candidates = [...memberById.values()].filter(member => !member.deleted && !group.members.some(membership => membership.memberId === member.memberId));

	const act = async (method: 'POST' | 'PUT', path: string, body: object, after?: () => void) => {
		setBusy(true);
		setError(undefined);
		try {
			await api(method, `/v1/groups/${group.groupId}${path}`, body);
			await queryClient.invalidateQueries({ queryKey: queryKeys.group(group.groupId) });
			after?.();
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	};
	const showDialog = (kind: 'add' | 'dissolve') => {
		setError(undefined);
		setOpen(false);
		setDialog(kind);
	};
	const closeDialog = () => {
		setDialog(undefined);
		setError(undefined);
	};
	const switchPerspective = (memberId: string) => {
		setOpen(false);
		navigate(entry(memberId));
	};
	const openTimeline = (memberId: string) => {
		setOpen(false);
		onOpenTimeline(memberId);
	};

	return (
		<>
			<Popover.Root open={open} onOpenChange={next => {
				setOpen(next);
				if (!next) setError(undefined);
			}}>
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label={`群成员（${group.members.length} 人）`}
						title={`群成员（${group.members.length} 人）`}
						className={clsx(
							'inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-accent',
							open ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
						)}
					>
						<Users size={16} className="shrink-0" />
						<span className="tabular-nums">{group.members.length}</span>
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						align="end"
						sideOffset={6}
						collisionPadding={8}
						aria-label="群成员"
						className="@container z-50 flex max-h-[min(33rem,calc(100dvh-4.5rem))] w-[min(26rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-lg border border-line bg-raised p-1 shadow-lg"
					>
						<div className="min-h-0 max-h-[min(24rem,calc(100dvh-13rem))] overflow-y-auto overscroll-contain">
							{memberships.length === 0
								? <div className="px-3 py-4 text-center text-[13px] text-fg-3">暂无成员</div>
								: (
									<div className="divide-y divide-line">
										{memberships.map(membership => (
											<GroupMemberRow
												key={membership.memberId}
												membership={membership}
												member={memberById.get(membership.memberId)}
												state={states.data?.get(membership.memberId)}
												self={membership.memberId === perspective.memberId}
												isOwner={membership.memberId === group.ownerMemberId}
												editable={editable}
												canRemove={manage && membership.memberId !== group.ownerMemberId}
												busy={busy}
												onTimeline={openTimeline}
												onSwitch={switchPerspective}
												onWatch={watching => void act('PUT', `/members/${membership.memberId}/watching`, { watching })}
												onRemove={() => void act('POST', '/members', { requesterMemberId: perspective.memberId, remove: [membership.memberId] })}
											/>
										))}
									</div>
								)}
						</div>
						<div className="mt-1 shrink-0 border-t border-line px-2 pb-1 pt-2">
							<div className="truncate text-xs text-fg-3" title={`创建于 ${created}`}>
								创建于 {created}
							</div>
							{!editable && <div className="mt-1 text-xs text-fg-3">该群聊已解散，仅可查看。</div>}
							{editable && !manage && (
								<div className="mt-1 text-xs text-fg-3">
									{perspective.type === 'ai'
										? <>正以 <SelfName name={perspective.name} /> 的视角查看，无法代其添加成员、移出成员或解散群聊。</>
										: <>仅创建者 {owner?.name ?? ''} 可以添加成员、移出成员和解散群聊。</>}
								</div>
							)}
							{error && <div className="mt-1 text-[13px] text-danger">操作失败：{error}</div>}
							{manage && (
								<div className="mt-2 flex flex-wrap items-center justify-end gap-2">
									<Button disabled={busy} onClick={() => showDialog('add')}><UserPlus size={14} />添加成员</Button>
									<Button variant="ghost" className="text-danger" disabled={busy} onClick={() => showDialog('dissolve')}>解散群聊</Button>
								</div>
							)}
						</div>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			{dialog === 'add' && (
				<AddMembersDialog
					open
					onOpenChange={next => { if (!next) closeDialog(); }}
					candidates={candidates}
					busy={busy}
					error={dialog === 'add' ? error : undefined}
					onAdd={ids => void act('POST', '/members', {
						requesterMemberId: perspective.memberId,
						add: ids,
					}, closeDialog)}
				/>
			)}
			<ConfirmDialog
				open={dialog === 'dissolve'}
				onOpenChange={next => { if (!next) closeDialog(); }}
				title={`解散「${group.name}」？`}
				detail="解散后，所有成员均无法再在该群中发送消息，聊天记录将保留。"
				confirmLabel="解散"
				busy={busy}
				error={dialog === 'dissolve' ? error : undefined}
				onConfirm={() => void act('POST', '/dissolve', { requesterMemberId: perspective.memberId }, closeDialog)}
			/>
		</>
	);
}

function GroupMemberRow({ membership, member, state, self, isOwner, editable, canRemove, busy, onTimeline, onSwitch, onWatch, onRemove }: {
	membership: IGroup['members'][number];
	member: IMember | undefined;
	state: IMemberState | undefined;
	self: boolean;
	isOwner: boolean;
	editable: boolean;
	canRemove: boolean;
	busy: boolean;
	onTimeline: (memberId: string) => void;
	onSwitch: (memberId: string) => void;
	onWatch: (watching: boolean) => void;
	onRemove: () => void;
}) {
	const status = member?.type === 'ai' ? state?.status : undefined;
	const canSwitch = !!member && !member.purged && !self;
	const canTimeline = member?.type === 'ai' && !member.purged;
	const isAi = member?.type === 'ai';
	return (
		<div className="flex items-center gap-2 px-2 py-1.5">
			<div className="relative shrink-0">
				<Avatar member={member} size={28} />
				<StatusDot status={status} className="absolute -bottom-0.5 -right-0.5 size-2 ring-2 ring-raised" />
			</div>
			<div className="flex min-w-0 flex-1 items-center gap-1.5">
				<AiTag member={member} />
				<span className={clsx('max-w-[60%] shrink-0 truncate text-[13px]', self ? 'font-semibold' : 'font-medium')}>
					{self && member ? <SelfName name={member.name} /> : member?.name ?? '未知成员'}
				</span>
				<MemberNote member={member} />
				{status && status !== 'idle' && (
					<span className={clsx('shrink-0 text-[11px]', statusColor(status))}>{STATUS_LABELS[status]}</span>
				)}
			</div>
			<div className="flex shrink-0 items-center gap-0.5">
				{canTimeline && member && (
					<IconButton label={`查看 ${member.name} 的时间线`} onClick={() => onTimeline(member.memberId)}>
						<ScrollText size={15} />
					</IconButton>
				)}
				{canSwitch && member && (
					<IconButton label={`切换到 ${member.name} 的视角`} onClick={() => onSwitch(member.memberId)}>
						<Eye size={15} />
					</IconButton>
				)}
				{self && (
					<span role="img" aria-label="当前视角" title="当前视角" className="inline-flex size-8 shrink-0 items-center justify-center text-accent">
						<Check size={15} />
					</span>
				)}
				{isAi && member && (
					<label className="ml-1 flex shrink-0 items-center gap-1.5 text-xs text-fg-2" title="关注后，群中任何成员发言都会唤醒该成员，无需点名">
						<span className="@max-[24rem]:hidden">关注</span>
						<Switch checked={membership.watching} label={`${member.name} 关注该群聊`} disabled={!editable || busy} onChange={onWatch} />
					</label>
				)}
				{canRemove && <Button className="ml-1" disabled={busy} onClick={onRemove}>移出</Button>}
				{isOwner && <span className="tag ml-1">创建者</span>}
			</div>
		</div>
	);
}

function statusColor(status: MemberStatus): string {
	if (status === 'failed') return 'text-danger';
	if (status === 'waiting_approval') return 'text-attention';
	return 'text-fg-3';
}
