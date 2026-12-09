import { promptText } from '../prompts/index.ts';
import { runScript } from '../code/quickjs.ts';
import { invalid } from '../common/errors.ts';
import { imageResourceId, resourceImage } from '../resources/resources.ts';
import { ExecutionClock } from './clock.ts';
import { BACKGROUND_AFTER_MS, CodeScope, type ToolExecutor } from './executor.ts';
import { MORE_TOOLS_NAME, type ITool, type IToolContext, type IToolText, type Tools } from './tools.ts';

const NAME = 'run_tool_script';
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** 纯 JS 最多执行多久（不算等工具结果的时间）。 */
const CPU_LIMIT_MS = 60 * 1000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
/** 一段脚本的结果最多附多少张图片。 */
const MAX_IMAGES = 10;

const description = () => promptText().tools.runToolScript.description(BACKGROUND_AFTER_MS / 1000);

export interface IRunToolScriptDependencies {
	readonly tools: Tools;
	readonly executor: ToolExecutor;
}

/** 执行脚本，脚本里可以调用这个成员能用的工具。依赖延后取得：工具列表和执行器要先包含这个工具才能创建。 */
export function createRunToolScriptTool(dependencies: () => IRunToolScriptDependencies): ITool {
	return {
		name: NAME,
		label: '用脚本调用工具',
		description: description(),
		parameters: {
			type: 'object',
			properties: {
				script: { type: 'string', description: promptText().tools.runToolScript.script },
				timeout_ms: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_MS, description: promptText().tools.runToolScript.timeout(DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS) },
			},
			required: ['script'],
			additionalProperties: false,
		},
		defaultPolicy: 'allow',
		approvable: false,
		background: true,
		describe(memberId) {
			const tools = dependencies().tools.available(memberId).filter(tool => tool.name !== NAME);
			return `${description()}\n\n${promptText().tools.runToolScript.toolsHead}\n\`\`\`ts\n${declareTools(tools)}\n\`\`\``;
		},
		async execute(context, args) {
			const script = args['script'];
			if (typeof script !== 'string' || !script.trim()) throw invalid(promptText().tools.runToolScript.errorScript);
			const timeoutMs = args['timeout_ms'] ?? DEFAULT_TIMEOUT_MS;
			if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
				throw invalid(promptText().tools.runToolScript.errorTimeout(MAX_TIMEOUT_MS));
			}
			if (!context.call) throw invalid(promptText().tools.runToolScript.errorOnlyInRun(NAME));
			const { tools, executor } = dependencies();
			const available = tools.available(context.memberId).filter(tool => tool.name !== NAME);

			// 脚本结束、超时、运行中止或任务取消时，中止脚本和它还没完成的调用。
			const controller = new AbortController();
			const onAbort = () => controller.abort(context.signal.reason);
			context.signal.addEventListener('abort', onAbort, { once: true });
			const clock = context.clock ?? new ExecutionClock();
			const stopTimer = new AbortController();
			void clock.after(timeoutMs, stopTimer.signal).then(() => {
				if (!stopTimer.signal.aborted) controller.abort(new Error(promptText().tools.runToolScript.errorScriptTimeout(timeoutMs / 1000)));
			});
			const nested: IToolContext = { ...context, signal: controller.signal, clock, inScript: true };
			const scope = new CodeScope();
			const images = new ScriptImages();
			/** 脚本里的工具调用产生的系统提示；脚本结束后交给外层，在结果之后注入，不写进脚本正文。 */
			const notices: string[] = [];
			const functions = new Map(available.map(tool => [tool.name, async (toolArgs: Record<string, unknown>) => {
				const result = await executor.callInCode(nested, scope, tool.name, toolArgs);
				if (result.notices) notices.push(...result.notices);
				if (result.isError) throw new Error(result.output);
				const value = result.value ?? result.output;
				images.collect(value);
				return value;
			}]));
			try {
				// 纯 JS 一直占着线程时计时器不会触发，所以 CPU 时间也不能超过超时时间。
				const cpuLimitMs = Math.min(CPU_LIMIT_MS, timeoutMs);
				const result = await runScript({
					code: script, functions, cpuLimitMs, memoryLimitBytes: MEMORY_LIMIT_BYTES, signal: controller.signal, replace: value => images.replace(value),
				});
				if (!result.ok) throw invalid(result.output);
				const content = images.attach(result.output);
				return notices.length > 0 ? { ...content, notices } : content;
			} finally {
				stopTimer.abort();
				context.signal.removeEventListener('abort', onAbort);
				controller.abort(new Error(promptText().tools.runToolScript.errorScriptEnded));
			}
		},
	};
}

/**
 * 脚本里的图片：只认这段脚本里工具返回过的图片，脚本自己拼出来的地址不认。
 * 输出里的图片换成「[图片 N：来源]」，按编号附在结果后面；同一张图只附一次，超出上限的注明没有附上。
 */
class ScriptImages {
	/** 工具返回过的图片：资源 ID 到来源。来源用工具返回时的，脚本改了也不影响。 */
	private readonly returned = new Map<string, string | undefined>();
	/** 输出里出现的图片：资源 ID 到编号。 */
	private readonly numbers = new Map<string, number>();

	collect(value: unknown): void {
		const id = imageResourceId(value);
		if (id !== undefined) {
			const source = (value as { source?: unknown }).source;
			if (!this.returned.get(id)) this.returned.set(id, typeof source === 'string' && source ? source : undefined);
		} else if (Array.isArray(value)) {
			value.forEach(item => this.collect(item));
		} else if (typeof value === 'object' && value !== null) {
			Object.values(value).forEach(item => this.collect(item));
		}
	}

	replace(value: unknown): string | undefined {
		const id = imageResourceId(value);
		if (id === undefined || !this.returned.has(id)) return undefined;
		let number = this.numbers.get(id);
		if (number === undefined) this.numbers.set(id, number = this.numbers.size + 1);
		const source = this.returned.get(id);
		return `[图片 ${number}${source ? `：${source}` : ''}${number > MAX_IMAGES ? '，未附上' : ''}]`;
	}

	attach(output: string): IToolText {
		const ids = [...this.numbers.keys()];
		const omitted = ids.length - MAX_IMAGES;
		const note = omitted > 0 ? `\n\n[最多附上 ${MAX_IMAGES} 张图片，另有 ${omitted} 张未附上，需要时可直接调用相应的工具查看]` : '';
		return { text: output + note, images: ids.slice(0, MAX_IMAGES).map(resourceImage) };
	}
}

/** 脚本里的图片类型：模型接口的图片输入，加上说明来源的 source 和存图片的文件 path。 */
const TYPE_DECLARATION = "type InputImage = { type: 'input_image'; image_url: string; detail: 'auto'; source: string; path: string };";
const inputImageDeclaration = () => [promptText().tools.runToolScript.inputImageDeclaration, TYPE_DECLARATION].join('\n');
/** 按工具的定义生成 TypeScript 风格的声明，让模型知道脚本里怎么调用、会返回什么。 */
function declareTools(tools: readonly ITool[]): string {
	const lines = [inputImageDeclaration(), '', 'declare const tools: {'];
	// 工具和参数的说明都在直接调用的定义里，这里只写参数和返回的类型。渐进式工具只列名字，参数和返回类型用 more_tools 查；
	// 脚本里可以直接调用渐进式工具，不用写 more_tools。
	for (const tool of tools.filter(item => !item.progressive && item.name !== MORE_TOOLS_NAME)) {
		lines.push(`\t${tool.name}(args: ${declareType(tool.parameters, 1, false)}): Promise<${tool.returns ?? 'string'}>;`);
	}
	lines.push('};');
	const progressive = tools.filter(item => item.progressive).map(item => item.name);
	if (progressive.length > 0) lines.push(promptText().tools.runToolScript.progressiveNote(progressive.join(promptText().directory.listSeparator)));
	return lines.join('\n');
}

/** JSON Schema 写成 TypeScript 类型；comments 为 true 时字段的 description 写成注释。 */
export function declareType(schema: unknown, depth: number, comments = true): string {
	if (typeof schema !== 'object' || schema === null) return 'unknown';
	const { type, enum: values, items, properties, required } = schema as Record<string, unknown>;
	if (Array.isArray(values)) return values.map(value => JSON.stringify(value)).join(' | ');
	if (Array.isArray(type)) return type.map(item => declareType({ ...schema, type: item }, depth, comments)).join(' | ');
	switch (type) {
		case 'string': return 'string';
		case 'integer':
		case 'number': return 'number';
		case 'boolean': return 'boolean';
		case 'null': return 'null';
		case 'array': return `Array<${declareType(items, depth, comments)}>`;
		case 'object': {
			if (typeof properties !== 'object' || properties === null) return 'Record<string, unknown>';
			const requiredNames = new Set(Array.isArray(required) ? required : []);
			const indent = '\t'.repeat(depth + 1);
			const fields = Object.entries(properties).map(([name, property]) => {
				const description = (property as { description?: unknown }).description;
				const comment = comments && typeof description === 'string' ? ` // ${description.replace(/\s*\n\s*/g, ' ')}` : '';
				return `${indent}${name}${requiredNames.has(name) ? '' : '?'}: ${declareType(property, depth + 1, comments)};${comment}`;
			});
			return fields.length === 0 ? '{}' : `{\n${fields.join('\n')}\n${'\t'.repeat(depth)}}`;
		}
		default: return 'unknown';
	}
}
