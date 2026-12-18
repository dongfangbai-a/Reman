import type { IConversationSummary } from '../api/types.ts';

/** 视角页对话列表的排序：按最新消息（默认，服务端的顺序），按名字。 */
export type ConversationSort = 'recent' | 'name';

/**
 * 对话列表的排序：按名字和成员页一样用中文排序规则；按最新消息保留服务端给的顺序
 * （最后一条消息从新到旧，没有消息的群按创建时间，私聊排在这种群后面）。
 */
export function sortConversations(conversations: readonly IConversationSummary[], sort: ConversationSort): IConversationSummary[] {
	if (sort !== 'name') return [...conversations];
	return [...conversations].sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
}
