import { invalid } from '../../common/errors.ts';
import { promptText } from '../../prompts/index.ts';
import type { Groups, IGroup } from '../../groups/groups.ts';
import type { Describer } from '../../runs/describe.ts';
import type { ITool } from '../tools.ts';

const ACTIONS = ['create', 'update_members', 'dissolve', 'watch', 'unwatch'] as const;

/** 创建群聊、调整成员、解散，以及自己关注或取消关注群聊。 */
export function createManageGroupTool(groups: Groups, describer: Describer): ITool {
	const summary = (group: IGroup) => {
		const t = promptText().tools.manageGroup;
		return t.summary(group.name, group.groupId, group.members.map(membership => describer.member(membership.memberId)).join(t.listSeparator));
	};
	return {
		name: 'manage_group',
		label: '管理群聊',
		progressive: true,
		description: promptText().tools.manageGroup.description,		defaultPolicy: 'ask',
		enabledByDefault: false,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: [...ACTIONS] },
				name: { type: 'string', description: promptText().tools.manageGroup.name },
				group_id: { type: 'string', description: promptText().tools.manageGroup.groupId },
				add_member_ids: { type: 'array', items: { type: 'string' }, description: promptText().tools.manageGroup.addMembers },
				remove_member_ids: { type: 'array', items: { type: 'string' }, description: promptText().tools.manageGroup.removeMembers },
			},
			required: ['action'],
			additionalProperties: false,
		},
		execute(context, args) {
			const action = args['action'];
			if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) throw invalid(promptText().tools.manageGroup.errorAction(ACTIONS.join(promptText().tools.manageGroup.listSeparator)));
			const add = memberIds(args, 'add_member_ids');
			const remove = memberIds(args, 'remove_member_ids');
			if (action === 'create') {
				const name = args['name'];
				if (typeof name !== 'string') throw invalid(promptText().tools.manageGroup.errorName);
				groups.checkInvites(context.memberId, add);
				return promptText().tools.manageGroup.created(summary(groups.create(context.memberId, name, add)));
			}
			const groupId = args['group_id'];
			if (typeof groupId !== 'string') throw invalid(promptText().tools.manageGroup.errorGroupId(action));
			switch (action) {
				case 'update_members':
					if (add.length === 0 && remove.length === 0) throw invalid(promptText().tools.manageGroup.errorEmptyUpdate);
					if (remove.length === 1 && remove[0] === context.memberId && add.length === 0) {
						const group = groups.updateMembers(context.memberId, groupId, [], remove);
						return promptText().tools.manageGroup.left(group.name, group.groupId);
					}
					groups.checkInvites(context.memberId, add, groupId);
					return promptText().tools.manageGroup.updated(summary(groups.updateMembers(context.memberId, groupId, add, remove)));
				case 'dissolve': {
					const group = groups.requireMember(groupId, context.memberId);
					groups.dissolve(context.memberId, groupId);
					return promptText().tools.manageGroup.dissolved(group.name, group.groupId);
				}
				default: {
					const group = groups.setWatching(groupId, context.memberId, action === 'watch', 'self');
					return promptText().tools.manageGroup.followChanged(action === 'watch', group.name, group.groupId);
				}
			}
		},
	};
}

function memberIds(args: Record<string, unknown>, key: string): string[] {
	const value = args[key];
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw invalid(promptText().tools.manageGroup.errorMembers(key));
	return value;
}
