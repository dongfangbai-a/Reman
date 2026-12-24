import { useState, type RefObject } from 'react';
import { api } from '../api/client.ts';
import type { IMember } from '../api/types.ts';
import { Composer, type IComposerHandle, type IOutgoing } from '../chat/Composer.tsx';
import { ModelPill } from '../chat/ModelPill.tsx';
import { recordSent } from '../chat/sentHistory.ts';
import { errorMessage } from '../lib/errors.ts';
import { useIsPhone } from '../lib/media.ts';
import { timelineDraftKey } from '../stores.ts';

/**
 * 直接对成员说话：不属于任何对话，进它的时间线并唤醒它。输入框和对话里的一样，可以带附件，没有点名。
 * 草稿按成员保存；打开时不抢输入焦点，和对话并排时光标留在对话的输入框。
 */
export function TimelineInput({ member, composer }: { member: IMember; composer: RefObject<IComposerHandle | null> }) {
	const [error, setError] = useState<string>();
	const phone = useIsPhone();
	// 草稿和发送历史都记在这个 key 上：同一个成员的时间线，从哪一面打开都是同一个输入框。
	const key = timelineDraftKey(member.memberId);

	const send = async (outgoing: IOutgoing) => {
		setError(undefined);
		try {
			await api('POST', `/v1/members/${member.memberId}/timeline`, {
				text: outgoing.text,
				attachments: outgoing.attachments.map(item => item.attachmentId),
			});
			// 送到了才记进发送历史，发送失败的不会翻出来。
			recordSent(key, outgoing);
		} catch (caught) {
			setError(errorMessage(caught));
			composer.current?.restore(outgoing);
		}
	};

	return (
		<div className="shrink-0">
			{error && <div className="center-column px-4 pb-1 text-xs text-danger">发送失败：{error}</div>}
			<Composer
				ref={composer}
				draftKey={key}
				placeholder={`对 ${member.name} 说…`}
				mentionCandidates={undefined}
				autoFocus={false}
				className="center-column px-4 pb-4 pt-1"
				onSend={outgoing => void send(outgoing)}
			>
				{/* 手机上顶部放不下模型标签：放到输入框底部一行中间（附件和发送按钮之间）。成员状态看顶部头像上的圆点，不在这里重复。 */}
				{phone && <ModelPill member={member} tall side="top" />}
			</Composer>
		</div>
	);
}
