import { invalid } from '../../common/errors.ts';
import { isRecord } from '../../common/json.ts';
import type { Members } from '../../members/members.ts';
import { MAX_ATTACHMENTS, type Attachments } from '../../messages/attachments.ts';
import type { ConversationTarget, Messages } from '../../messages/messages.ts';
import { resolveToolPath } from '../paths.ts';
import type { DataProtection } from '../protection.ts';
import type { ITool } from '../tools.ts';

/** 给私聊对象或群聊发消息。成员发出的每条消息都经过这里。 */
export function createSendMessageTool(messages: Messages, attachments: Attachments, members: Members, protection: DataProtection): ITool {
	// 只按 ID 找目标，名字是独立的核对项，绝不按另一字段自动改投。
	const validate = (sender: string, args: Record<string, unknown>) => {
		const { target, target_name: name, text } = args;
		if (typeof name !== 'string' || !name.trim()) throw invalid('缺少 target_name，消息未发送。请填写通讯录中的成员名或群聊名。');
		const conversation = parseTarget(target, 'target');
		if (typeof text !== 'string') throw invalid('missing text');
		const entries = parseMentions(args.mentions);
		const mentions = entries === 'all' ? 'all' as const : [...entries.keys()];
		const destination = messages.resolveRecipients(sender, conversation, mentions);
		if (name !== destination.name) throw invalid('收件人名称与 ID 不匹配，消息未发送。请核对通讯录中的 target_name 和 target 后重试。');
		if (entries !== 'all') {
			for (const [id, memberName] of entries) {
				if (members.name(id) !== memberName) throw invalid(`mentions 中 ${id} 的名称与 ID 不匹配，消息未发送。请核对群成员名单后重试。`);
			}
		}
		return { conversation, text, mentions, entries };
	};
	return {
		name: 'send_message',
		label: '发送消息',
		description: 'Send a direct message to one member, or send a message in a group chat; do not use it to reply to user input.',
		parameters: {
			type: 'object',
			properties: {
				target_name: { type: 'string', description: 'Exact member or group name from Contacts, without the ID or type. It must match target.' },
				target: { type: 'string', description: 'ID of that same member (M_) or group (G_). Check both fields before sending.' },
				text: { type: 'string', description: 'Message text; it may be empty when there are attachments' },
				mentions: {
					anyOf: [
						{ type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'id'], properties: {
							name: { type: 'string', description: 'Exact group member name.' },
							id: { type: 'string', description: 'Matching member ID (M_).' },
						} } },
						{ type: 'array', items: { type: 'string', enum: ['all'] }, minItems: 1, maxItems: 1 },
					],
					description: 'Group chats only: list matching name and id pairs for other group members, or use ["all"] alone. Writing a name in text does not notify members who do not follow the group.',
				},
				attachments: {
					type: 'array',
					items: { type: 'string' },
					description: `Paths of files to send as attachments; relative paths are resolved from the working directory; at most ${MAX_ATTACHMENTS}`,
				},
			},
			required: ['target_name', 'target', 'text'],
			additionalProperties: false,
		},
		refuseReason(context, args) { validate(context.memberId, args); return undefined; },
		// 附件会复制一份，副本谁都能读：发令牌、密钥这类敏感文件和读它们一样要审批。
		protectedReasons: (context, args) => protection.readReasons(attachmentPaths(context.workingDirectory, args['attachments'])),
		execute(context, args) {
			// 审批等待期间通讯录和群成员可能变化，导入附件前必须重新查询。
			const { conversation, text, mentions, entries } = validate(context.memberId, args);
			const paths = attachmentPaths(context.workingDirectory, args['attachments']);
			const attachmentIds = paths.map(path => attachments.importFile(path).attachmentId);
			messages.send(context.memberId, conversation, text, mentions, attachmentIds, null, context.call?.itemId ?? null);
			const withAttachments = attachmentIds.length > 0 ? `, ${attachmentIds.length} attachments` : '';
			// 发给谁在调用的参数里已经有了，不再写一遍。
			if (conversation.kind === 'direct') return `Sent${withAttachments}`;
			// 写明点名了谁（按模型给的顺序）：漏了点名时模型能从结果里看出来，自己补发。
			const mentioned = entries === 'all' ? 'mentioning everyone'
				: entries.size > 0 ? `mentioning ${[...entries.values()].join(', ')}`
					: 'no mention';
			return `Sent${withAttachments}, ${mentioned}`;
		},
	};
}

/** 逐项核对后才能按 ID 去重；禁止混入 all 把部分点名扩大到全群。 */
function parseMentions(value: unknown): Map<string, string> | 'all' {
	const entries = new Map<string, string>();
	if (value === undefined) return entries;
	if (!Array.isArray(value)) throw invalid('mentions 必须是群成员 {name, id} 数组或 ["all"]。');
	if (value.length === 1 && value[0] === 'all') return 'all';
	for (const [index, item] of value.entries()) {
		if (!isRecord(item) || Object.keys(item).length !== 2 || typeof item.name !== 'string' || !item.name.trim()
			|| typeof item.id !== 'string' || !item.id.startsWith('M_')) {
			throw invalid(`mentions[${index}] 必须同时填写群成员的 name 和 id。点名所有人请单独使用 ["all"]。`);
		}
		if (entries.has(item.id) && entries.get(item.id) !== item.name) throw invalid('mentions 中同一个 ID 对应多个名称，消息未发送。请核对群成员名单。');
		entries.set(item.id, item.name);
	}
	return entries;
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
