import { invalid } from '../../common/errors.ts';
import { promptText } from '../../prompts/index.ts';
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
		description: promptText().tools.sendMessage.description,
		parameters: {
			type: 'object',
			properties: {
				target: { type: 'string', description: promptText().tools.sendMessage.target },
				text: { type: 'string', description: promptText().tools.sendMessage.text },
				mentions: {
					type: 'array',
					items: { type: 'string' },
					description: promptText().tools.sendMessage.mentions,
				},
				attachments: {
					type: 'array',
					items: { type: 'string' },
					description: promptText().tools.sendMessage.attachments(MAX_ATTACHMENTS),
				},
			},
			required: ['target', 'text'],
			additionalProperties: false,
		},
		// 附件会复制一份，副本谁都能读：发令牌、密钥这类敏感文件和读它们一样要审批。
		protectedReasons: (context, args) => protection.readReasons(attachmentPaths(context.workingDirectory, args['attachments'])),
		execute(context, args) {
			const { target, text, mentions } = args;
			if (typeof target !== 'string') throw invalid(promptText().tools.sendMessage.errorTarget);
			if (typeof text !== 'string') throw invalid(promptText().tools.sendMessage.errorText);
			if (mentions !== undefined && (!Array.isArray(mentions) || !mentions.every(item => typeof item === 'string'))) {
				throw invalid(promptText().tools.sendMessage.errorMentions);
			}
			const paths = attachmentPaths(context.workingDirectory, args['attachments']);
			const mentionList = (mentions ?? []) as string[];
			const conversation = parseTarget(target, 'target');
			const attachmentIds = paths.map(path => attachments.importFile(path).attachmentId);
			const message = messages.send(context.memberId, conversation, text, mentionList.includes('all') ? 'all' : mentionList, attachmentIds, null, context.call?.itemId ?? null);
			const withAttachments = attachmentIds.length > 0 ? promptText().tools.sendMessage.attachmentsSuffix(attachmentIds.length) : '';
			// 发给谁在调用的参数里已经有了，不再写一遍。
			if (conversation.kind === 'direct') return promptText().tools.sendMessage.sent(withAttachments);
			// 写明点名了谁（按模型给的顺序）：漏了点名时模型能从结果里看出来，自己补发。
			const t = promptText().tools.sendMessage;
			const mentioned = message.mentionAll ? t.mentionedAll
				: message.mentionedMemberIds.length > 0 ? t.mentioned([...new Set(mentionList)].map(memberId => members.require(memberId).name).join(t.nameSeparator))
					: t.noneMentioned;
			return t.sentWithMentions(withAttachments, mentioned);
		},
	};
}

/** 附件的绝对路径，相对路径从工作目录算起；参数不对时报错。 */
function attachmentPaths(workingDirectory: string, value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) throw invalid(promptText().tools.sendMessage.errorAttachments);
	if (value.length > MAX_ATTACHMENTS) throw invalid(promptText().tools.sendMessage.errorTooMany(MAX_ATTACHMENTS));
	return value.map(path => resolveToolPath(workingDirectory, path as string));
}

/** 成员 ID 是私聊，群聊 ID 是群聊；都不是时报错，name 是参数名。 */
export function parseTarget(value: unknown, name: string): ConversationTarget {
	if (typeof value === 'string' && value.startsWith('M_')) return { kind: 'direct', memberId: value };
	if (typeof value === 'string' && value.startsWith('G_')) return { kind: 'group', groupId: value };
	throw invalid(promptText().tools.sendMessage.errorTargetId(name));
}
