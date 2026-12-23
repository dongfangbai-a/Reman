import { invalid } from '../../common/errors.ts';
import type { Members } from '../../members/members.ts';
import { MAX_ATTACHMENTS, type Attachments } from '../../messages/attachments.ts';
import type { ConversationTarget, Messages } from '../../messages/messages.ts';
import { resolveToolPath } from '../paths.ts';
import type { DataProtection } from '../protection.ts';
import type { ITool } from '../tools.ts';

/** 给私聊对象或群聊发消息。成员发出的每条消息都经过这里。 */
export function createSendMessageTool(messages: Messages, attachments: Attachments, members: Members, protection: DataProtection): ITool {
	return {
		name: 'send_message',
		label: '发送消息',
		description: 'Send a direct message to one member, or send a message in a group chat; do not use it to reply to user input.',
		parameters: {
			type: 'object',
			properties: {
				target: { type: 'string', description: 'Member ID of the direct message peer (starts with M_), or a group chat ID (starts with G_)' },
				text: { type: 'string', description: 'Message text; it may be empty when there are attachments' },
				mentions: {
					type: 'array',
					items: { type: 'string' },
					description: 'Only for group chats: member IDs to mention; ["all"] mentions everyone. Writing a name in the text does not mention anyone; members who are not mentioned and do not follow the group are not reminded',
				},
				attachments: {
					type: 'array',
					items: { type: 'string' },
					description: `Paths of files to send as attachments; relative paths are resolved from the working directory; at most ${MAX_ATTACHMENTS}`,
				},
			},
			required: ['target', 'text'],
			additionalProperties: false,
		},
		// 附件会复制一份，副本谁都能读：发令牌、密钥这类敏感文件和读它们一样要审批。
		protectedReasons: (context, args) => protection.readReasons(attachmentPaths(context.workingDirectory, args['attachments'])),
		execute(context, args) {
			const { target, text, mentions } = args;
			if (typeof target !== 'string') throw invalid('missing target');
			if (typeof text !== 'string') throw invalid('missing text');
			if (mentions !== undefined && (!Array.isArray(mentions) || !mentions.every(item => typeof item === 'string'))) {
				throw invalid('mentions must be an array of strings');
			}
			const paths = attachmentPaths(context.workingDirectory, args['attachments']);
			const mentionList = (mentions ?? []) as string[];
			const conversation = parseTarget(target, 'target');
			const attachmentIds = paths.map(path => attachments.importFile(path).attachmentId);
			const message = messages.send(context.memberId, conversation, text, mentionList.includes('all') ? 'all' : mentionList, attachmentIds, null, context.call?.itemId ?? null);
			const withAttachments = attachmentIds.length > 0 ? `, ${attachmentIds.length} attachments` : '';
			// 发给谁在调用的参数里已经有了，不再写一遍。
			if (conversation.kind === 'direct') return `Sent${withAttachments}`;
			// 写明点名了谁（按模型给的顺序）：漏了点名时模型能从结果里看出来，自己补发。
			const mentioned = message.mentionAll ? 'mentioning everyone'
				: message.mentionedMemberIds.length > 0 ? `mentioning ${[...new Set(mentionList)].map(memberId => members.require(memberId).name).join(', ')}`
					: 'no mention';
			return `Sent${withAttachments}, ${mentioned}`;
		},
	};
}

/** 附件的绝对路径，相对路径从工作目录算起；参数不对时报错。 */
function attachmentPaths(workingDirectory: string, value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) throw invalid('attachments must be an array of file paths');
	if (value.length > MAX_ATTACHMENTS) throw invalid(`A message can have at most ${MAX_ATTACHMENTS} attachments`);
	return value.map(path => resolveToolPath(workingDirectory, path as string));
}

/** 成员 ID 是私聊，群聊 ID 是群聊；都不是时报错，name 是参数名。 */
export function parseTarget(value: unknown, name: string): ConversationTarget {
	if (typeof value === 'string' && value.startsWith('M_')) return { kind: 'direct', memberId: value };
	if (typeof value === 'string' && value.startsWith('G_')) return { kind: 'group', groupId: value };
	throw invalid(`${name} must be a member ID (starting with M_) or a group chat ID (starting with G_)`);
}
