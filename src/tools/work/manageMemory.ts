import { invalid } from '../../common/errors.ts';
import { promptText } from '../../prompts/index.ts';
import { MEMORY_LIMIT, applyMemoryOperation, checkMemoryLimit, memoryLength, type Memories, type MemoryOperation } from '../../members/memory.ts';
import type { ITool } from '../tools.ts';

export const MANAGE_MEMORY_TOOL_NAME = 'manage_memory';

/** 修改自己的长期记忆。总是可用；改了不刷新上下文开头的快照。 */
export function createManageMemoryTool(memories: Memories): ITool {
	return {
		name: MANAGE_MEMORY_TOOL_NAME,
		label: '管理记忆',
		description: promptText().tools.manageMemory.description(MEMORY_LIMIT),		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['add', 'replace'], description: promptText().tools.manageMemory.action },
				text: { type: 'string', description: promptText().tools.manageMemory.text },
				old_text: { type: 'string', description: promptText().tools.manageMemory.oldText },
				new_text: { type: 'string', description: promptText().tools.manageMemory.newText },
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
			const t = promptText().tools.manageMemory;
			const done = operation.op === 'add' ? t.added : operation.newText ? t.edited : t.deleted;
			return `${done}。${memoryLength(next)}`;
		},
	};
}

function readOperation(args: Record<string, unknown>): MemoryOperation {
	if (args['action'] === 'add') {
		if (typeof args['text'] !== 'string') throw invalid(promptText().tools.manageMemory.errorText);
		return { op: 'add', text: args['text'] };
	}
	if (args['action'] === 'replace') {
		if (typeof args['old_text'] !== 'string') throw invalid(promptText().tools.manageMemory.errorOldText);
		if (typeof args['new_text'] !== 'string') throw invalid(promptText().tools.manageMemory.errorNewText);
		return { op: 'replace', oldText: args['old_text'], newText: args['new_text'] };
	}
	throw invalid(promptText().tools.manageMemory.errorAction);
}
