import { invalid } from '../../common/errors.ts';
import { MEMORY_LIMIT, applyMemoryOperation, checkMemoryLimit, memoryLength, type Memories, type MemoryOperation } from '../../members/memory.ts';
import type { ITool } from '../tools.ts';

/*
修改你的长期记忆。记忆始终位于开头的「# 你的记忆」一节，不会被整理为摘要；修改后，该节需要一段时间才会更新。记忆最多 ${limit} 字。
**/
const manageMemoryDescription = (limit: number) => [
	'Edit your long-term memory in the "# Your memory" section at the start. Memory is never compacted into a summary; changes take a while to appear there.',
	`Memory holds at most ${limit} characters.`,
].join('\n');

export const MANAGE_MEMORY_TOOL_NAME = 'manage_memory';

/** 修改自己的长期记忆。总是可用；改了不刷新上下文开头的快照。 */
export function createManageMemoryTool(memories: Memories): ITool {
	return {
		name: MANAGE_MEMORY_TOOL_NAME,
		label: '管理记忆',
		description: manageMemoryDescription(MEMORY_LIMIT),
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['add', 'replace'], description: 'add appends at the end; replace swaps old_text for new_text' },
				text: { type: 'string', description: 'required for add: the content to add' },
				old_text: { type: 'string', description: 'required for replace: the original text in memory; it must match exactly and appear only once' },
				new_text: { type: 'string', description: 'required for replace: the new content; an empty string deletes it' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		execute(context, args) {
			const operation = readOperation(args);
			const current = memories.read(context.memberId);
			const next = applyMemoryOperation(current, operation);
			checkMemoryLimit(current, next);
			memories.write(context.memberId, next, false);
			const done = operation.op === 'add' ? 'Added' : operation.newText ? 'Edited' : 'Deleted';
			return `${done}. ${memoryLength(next)}`;
		},
	};
}

function readOperation(args: Record<string, unknown>): MemoryOperation {
	if (args['action'] === 'add') {
		if (typeof args['text'] !== 'string') throw invalid('add requires text');
		return { op: 'add', text: args['text'] };
	}
	if (args['action'] === 'replace') {
		if (typeof args['old_text'] !== 'string') throw invalid('replace requires old_text');
		if (typeof args['new_text'] !== 'string') throw invalid('replace requires new_text; pass an empty string to delete');
		return { op: 'replace', oldText: args['old_text'], newText: args['new_text'] };
	}
	throw invalid('action must be add or replace');
}
