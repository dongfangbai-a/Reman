import { promptText } from '../../prompts/index.ts';
import { MAX_PLAN_ITEM_LENGTH, MAX_PLAN_ITEMS, PLAN_STATUSES, readPlanItems, type Plans } from '../../plans/plans.ts';
import type { ITool } from '../tools.ts';

export const UPDATE_PLAN_TOOL_NAME = 'update_plan';

/**
 * 更新自己的计划：每次传完整的清单，整份替换，全部完成时清空。总是可用，不审批。
 * 直接调用时记下这次调用的条目，压缩后据此判断计划原文还在不在上下文里；在脚本里调用的参数可能是算出来的，不记。
 */
export function createUpdatePlanTool(plans: Plans): ITool {
	return {
		name: UPDATE_PLAN_TOOL_NAME,
		label: '更新计划',
		description: promptText().tools.updatePlan.description(MAX_PLAN_ITEMS, MAX_PLAN_ITEM_LENGTH),		parameters: {
			type: 'object',
			properties: {
				items: {
					type: 'array',
					description: promptText().tools.updatePlan.items,
					maxItems: MAX_PLAN_ITEMS,
					items: {
						type: 'object',
						properties: {
							text: { type: 'string', maxLength: MAX_PLAN_ITEM_LENGTH, description: promptText().tools.updatePlan.text(MAX_PLAN_ITEM_LENGTH) },
							status: { type: 'string', enum: [...PLAN_STATUSES], description: promptText().tools.updatePlan.status },
						},
						required: ['text', 'status'],
						additionalProperties: false,
					},
				},
			},
			required: ['items'],
			additionalProperties: false,
		},
		execute(context, args) {
			const items = readPlanItems(args['items']);
			plans.update(context.memberId, items, context.call && !context.inScript ? context.call.itemId : null);
			if (items.length === 0) return promptText().tools.updatePlan.cleared;
			return items.every(item => item.status === 'completed') ? promptText().tools.updatePlan.allDone : promptText().tools.updatePlan.updated;
		},
	};
}
