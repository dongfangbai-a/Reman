import { invalid } from '../../common/errors.ts';
import type { Groups, IGroup } from '../../groups/groups.ts';
import type { Describer } from '../../runs/describe.ts';
import type { ITool } from '../tools.ts';

/*
创建群聊、调整群聊成员、解散群聊，或关注、取消关注群聊。
- create：创建群聊，你为创建者。须提供 name，add_member_ids 为初始成员。
- update_members：创建者可以加入成员、移出其他成员；其他成员只能将自己移出，remove_member_ids 填写自己的 ID。创建者不能移出自己，如需结束群聊，使用 dissolve。
- dissolve：解散你创建的群聊。
- watch：关注你所在的群聊，此后该群的每条新消息都会提醒你处理。
- unwatch：取消关注，此后该群只有点名你的消息会提醒你。
除 create 外，均须提供 group_id。
**/
const manageGroupDescription = [
	'Create a group chat, change its members, dissolve it, or follow or unfollow it.',
	'- create: create a group chat with you as the creator. Requires name; add_member_ids are the initial members.',
	'- update_members: the creator can add members and remove other members; any other member can only remove themselves, putting their own ID in remove_member_ids. The creator cannot remove themselves; to end the group chat, use dissolve.',
	'- dissolve: dissolve a group chat you created.',
	'- watch: follow a group chat you are in; from then on every new message in it reminds you to handle it.',
	'- unwatch: stop following; from then on only messages that mention you remind you.',
	'All actions except create require group_id.',
].join('\n');

const formatFollowChanged = (watching: boolean, name: string, groupId: string) => `${watching ? 'You now follow' : 'You no longer follow'} group chat "${name}" (${groupId})`;

const ACTIONS = ['create', 'update_members', 'dissolve', 'watch', 'unwatch'] as const;

/** 创建群聊、调整成员、解散，以及自己关注或取消关注群聊。 */
export function createManageGroupTool(groups: Groups, describer: Describer): ITool {
	const summary = (group: IGroup) => {
		return `"${group.name}" (${group.groupId}), members: ${group.members.map(membership => describer.member(membership.memberId)).join(', ')}`;
	};
	return {
		name: 'manage_group',
		label: '管理群聊',
		progressive: true,
		description: manageGroupDescription,
		defaultPolicy: 'ask',
		enabledByDefault: false,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: [...ACTIONS] },
				name: { type: 'string', description: 'Group chat name, used only by create' },
				group_id: { type: 'string', description: 'Group chat ID (starts with G_)' },
				add_member_ids: { type: 'array', items: { type: 'string' }, description: 'Member IDs to add' },
				remove_member_ids: { type: 'array', items: { type: 'string' }, description: 'Member IDs to remove' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		execute(context, args) {
			const action = args['action'];
			if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) throw invalid(`action must be one of ${ACTIONS.join(', ')}`);
			const add = memberIds(args, 'add_member_ids');
			const remove = memberIds(args, 'remove_member_ids');
			if (action === 'create') {
				const name = args['name'];
				if (typeof name !== 'string') throw invalid('create requires name');
				groups.checkInvites(context.memberId, add);
				return `Created group chat ${summary(groups.create(context.memberId, name, add))}`;
			}
			const groupId = args['group_id'];
			if (typeof groupId !== 'string') throw invalid(`${action} requires group_id`);
			switch (action) {
				case 'update_members':
					if (add.length === 0 && remove.length === 0) throw invalid('update_members requires add_member_ids or remove_member_ids');
					if (remove.length === 1 && remove[0] === context.memberId && add.length === 0) {
						const group = groups.updateMembers(context.memberId, groupId, [], remove);
						return `You left group chat "${group.name}" (${group.groupId})`;
					}
					groups.checkInvites(context.memberId, add, groupId);
					return `Members updated, group chat ${summary(groups.updateMembers(context.memberId, groupId, add, remove))}`;
				case 'dissolve': {
					const group = groups.requireMember(groupId, context.memberId);
					groups.dissolve(context.memberId, groupId);
					return `Dissolved group chat "${group.name}" (${group.groupId})`;
				}
				default: {
					const group = groups.setWatching(groupId, context.memberId, action === 'watch', 'self');
					return formatFollowChanged(action === 'watch', group.name, group.groupId);
				}
			}
		},
	};
}

function memberIds(args: Record<string, unknown>, key: string): string[] {
	const value = args[key];
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw invalid(`${key} must be an array of member IDs`);
	return value;
}
