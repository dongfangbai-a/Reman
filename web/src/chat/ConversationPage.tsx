import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Settings } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, useParams } from 'react-router';
import { api } from '../api/client.ts';
import { conversationKey, queryKeys, sameTarget } from '../api/keys.ts';
import { useMemberStates } from '../api/member.ts';
import { useConversations, useGroup, useMembers } from '../api/queries.ts';
import type { ConversationTarget, IGroup, IMember } from '../api/types.ts';
import { HEADER_RIGHT } from '../layout/PanelToggles.tsx';
import { openMemberDialog, openTimelineColumn, useFocus } from '../layout/uiState.ts';
import { errorMessage } from '../lib/errors.ts';
import { useIsPhone } from '../lib/media.ts';
import { usePerspective } from '../perspective/perspective.tsx';
import { draftKey, usePreferences } from '../stores.ts';
import { Avatar, GroupAvatar } from '../ui/Avatar.tsx';
import { BackButton } from '../ui/BackLink.tsx';
import { IconButton } from '../ui/Button.tsx';
import { AiTag, MemberNote } from '../ui/MemberNote.tsx';
import { SelfName } from '../ui/SelfName.tsx';
import { StatusDot } from '../ui/StatusDot.tsx';
import { ActivityBar } from './ActivityBar.tsx';
import { forgetTimelineMember, rememberTimelineMember, resolveTimelineMember } from './timelineMember.ts';
import { Composer, DropHint, useFileDrop, type IComposerHandle, type IOutgoing } from './Composer.tsx';
import { DirectoryPill } from './DirectoryPill.tsx';
import { GroupMembersPopover } from './GroupMembersPopover.tsx';
import { MessageList, type IPendingMessage } from './MessageList.tsx';
import { ModelPill } from './ModelPill.tsx';
import { recordSent } from './sentHistory.ts';

/** 视角页中间的私聊或群聊：顶部、消息列表、输入框。 */
export function ConversationPage() {
	const { perspectiveId, kind, targetId } = useParams();
	if (!targetId || (kind !== 'direct' && kind !== 'group')) return <Navigate to={`/as/${perspectiveId}`} replace />;
	const target: ConversationTarget = kind === 'direct' ? { kind, memberId: targetId } : { kind, groupId: targetId };
	return <Conversation key={`${kind}:${targetId}`} target={target} />;
}

function Conversation({ target }: { target: ConversationTarget }) {
	const perspective = usePerspective();
	const phone = useIsPhone();
	const queryClient = useQueryClient();
	const members = useMembers();
	const group = useGroup(target.kind === 'group' ? target.groupId : undefined);
	const conversations = useConversations(perspective.memberId);
	const composer = useRef<IComposerHandle>(null);
	const [pending, setPending] = useState<readonly IPendingMessage[]>([]);
	const states = useMemberStates();

	// 成员表和打开时间线的回调不跟着渲染变：消息列表里的每条消息据此跳过重画。
	const memberById = useMemo(() => new Map((members.data ?? []).map(member => [member.memberId, member])), [members.data]);
	const key = conversationKey(perspective.memberId, target);
	// 草稿、发送历史、时间线选中成员都记在这个「视角|对话」key 上：换对话不会串。
	const composerKey = draftKey(perspective.memberId, key);
	const storedTimelineMember = usePreferences(state => state.timelineMembers[composerKey]);
	const summary = conversations.data?.find(item => sameTarget(item.target, target));
	const peer = target.kind === 'direct' ? memberById.get(target.memberId) : undefined;
	const readonlyReason = perspective.type !== 'human'
		? <>正以 <SelfName name={perspective.name} /> 的视角查看，无法发送消息</>
		: blockedReason(perspective, target, peer, group.data);

	const deliver = async (message: IPendingMessage) => {
		setPending(list => list.map(item => item.localId === message.localId ? { ...item, error: undefined } : item));
		try {
			await api('POST', '/v1/messages', {
				senderMemberId: perspective.memberId,
				target,
				text: message.outgoing.text,
				mentions: message.outgoing.mentions,
				attachments: message.outgoing.attachments.map(item => item.attachmentId),
			});
			// 送到了才记进发送历史，发送失败的不会翻出来。重试成功的也记。
			recordSent(composerKey, message.outgoing);
			await queryClient.invalidateQueries({ queryKey: queryKeys.messages(perspective.memberId, key) });
			setPending(list => list.filter(item => item.localId !== message.localId));
		} catch (error) {
			setPending(list => list.map(item => item.localId === message.localId ? { ...item, error: errorMessage(error) } : item));
		}
	};
	const send = (outgoing: IOutgoing) => {
		const message: IPendingMessage = { localId: crypto.randomUUID(), outgoing, sentAt: Date.now(), error: undefined };
		setPending(list => [...list, message]);
		void deliver(message);
	};
	const restore = (message: IPendingMessage) => {
		setPending(list => list.filter(item => item.localId !== message.localId));
		composer.current?.restore(message.outgoing);
	};

	const aiPeer = peer?.type === 'ai';
	// 右边时间线一栏显示谁：这个对话上次点过的成员；没有时私聊 AI 对方、AI 视角自己，群聊真人视角空着。
	const defaultTimelineMember = aiPeer ? peer.memberId : perspective.type === 'ai' ? perspective.memberId : undefined;
	const timeline = resolveTimelineMember(storedTimelineMember, defaultTimelineMember, memberId => memberById.get(memberId), members.data !== undefined);
	const timelineMemberId = timeline.memberId;
	useLayoutEffect(() => {
		useFocus.setState({ conversationTimeline: timelineMemberId });
	}, [timelineMemberId]);
	useLayoutEffect(() => () => {
		useFocus.setState({ conversationTimeline: undefined });
	}, []);
	useEffect(() => {
		if (!timeline.clearStored) return;
		const current = usePreferences.getState().timelineMembers;
		const next = forgetTimelineMember(current, composerKey);
		if (next !== current) usePreferences.getState().set({ timelineMembers: next });
	}, [timeline.clearStored, composerKey]);
	const openTimeline = useCallback((memberId: string) => {
		const current = usePreferences.getState().timelineMembers;
		const next = rememberTimelineMember(current, composerKey, memberId);
		if (next !== current) usePreferences.getState().set({ timelineMembers: next });
		openTimelineColumn();
	}, [composerKey]);
	const openSettings = () => {
		if (peer) openMemberDialog({ kind: 'settings', memberId: peer.memberId });
	};

	const title = target.kind === 'direct' ? peer?.name ?? summary?.name ?? '' : group.data?.name ?? summary?.name ?? '';
	const mentionCandidates = target.kind === 'group'
		? (group.data?.members ?? []).map(membership => memberById.get(membership.memberId)).filter((member): member is IMember => !!member && member.memberId !== perspective.memberId)
		: undefined;
	const drop = useFileDrop(files => composer.current?.addFiles(files), readonlyReason === undefined);

	return (
		<div className="relative flex h-full min-w-0 flex-col" {...drop.handlers}>
			<header className={clsx('@container flex h-12 shrink-0 items-center gap-2.5 border-b border-line pl-4 md:pl-5', HEADER_RIGHT)}>
				<BackButton to={`/as/${perspective.memberId}`} />
				{target.kind === 'direct'
					? (
						<div className="relative shrink-0">
							<Avatar member={peer} size={26} />
							<StatusDot status={states.data?.get(target.memberId)?.status} className="absolute -bottom-0.5 -right-0.5 size-2 ring-2 ring-page" />
						</div>
					)
					: <GroupAvatar groupId={target.groupId} size={26} />}
				<AiTag member={peer} />
				<span className={clsx('truncate font-semibold', target.kind === 'direct' && 'shrink-0')}>{title}</span>
				<MemberNote member={peer} className="text-[13px]" />
				{/* 手机上模型标签和成员时间线一样放到输入框底部一行中间，顶部不再显示。只读视角没有输入框，标签仍留在顶部，不然就看不到了。 */}
				{aiPeer && !peer.deleted && <span className={clsx('flex min-w-0 @max-[30rem]:hidden', readonlyReason === undefined && 'max-md:hidden')}><ModelPill member={peer} /></span>}
				{aiPeer && !peer.deleted && <DirectoryPill member={peer} onOpenSettings={openSettings} />}
				<div className="flex-1" />
				{target.kind === 'direct' && peer && <IconButton label="成员设置" onClick={openSettings}><Settings size={17} /></IconButton>}
				{target.kind === 'group' && group.data && <GroupMembersPopover group={group.data} memberById={memberById} onOpenTimeline={openTimeline} />}
			</header>
			<MessageList
				target={target}
				memberById={memberById}
				pending={pending}
				onRetry={message => void deliver(message)}
				onRestore={restore}
				onOpenTimeline={openTimeline}
			/>
			<ActivityBar
				memberIds={target.kind === 'direct' ? [target.memberId, perspective.memberId] : (group.data?.members ?? []).map(membership => membership.memberId)}
				memberById={memberById}
				onOpenTimeline={openTimeline}
			/>
			{readonlyReason === undefined
				? (
					<Composer
						key={key}
						ref={composer}
						draftKey={composerKey}
						placeholder={`发送给 ${title}`}
						mentionCandidates={mentionCandidates}
						className="center-column px-5 pb-4 pt-1"
						onSend={send}
					>
						{/* 手机上顶部放不下模型标签：放到输入框底部一行中间（附件和发送按钮之间）。群聊没有模型标签，不放。 */}
						{phone && aiPeer && !peer.deleted && <ModelPill member={peer} tall side="top" />}
					</Composer>
				)
				: <div className="border-t border-line px-5 py-3 text-center text-[13px] text-fg-3">{readonlyReason}</div>}
			{drop.dragging && <DropHint />}
		</div>
	);
}


/** 真人视角不能在这个对话里发消息的原因；能发时为 undefined。 */
function blockedReason(perspective: IMember, target: ConversationTarget, peer: IMember | undefined, group: IGroup | undefined): ReactNode {
	if (target.kind === 'direct') {
		if (target.memberId === perspective.memberId) return '无法与自己私聊';
		if (!peer) return undefined;
		return peer.deleted ? `${peer.name} 已被删除，仅可查看` : undefined;
	}
	if (!group) return undefined;
	if (group.dissolved) return '群聊已解散，仅可查看';
	if (!group.members.some(membership => membership.memberId === perspective.memberId)) return <><SelfName name={perspective.name} /> 已不在该群聊中，仅可查看</>;
	return undefined;
}
