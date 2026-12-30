/** 工具名和参数；more_tools 的调用换成它实际调用的工具。 */
export function unwrapCall(name: string, args: unknown): { name: string; args: unknown; describe: boolean } {
	if (name === 'more_tools' && isRecord(args) && typeof args['tool_name'] === 'string') {
		if (args['action'] === 'call') return { name: args['tool_name'], args: args['arguments'] ?? {}, describe: false };
		return { name: args['tool_name'], args, describe: true };
	}
	return { name, args, describe: false };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
