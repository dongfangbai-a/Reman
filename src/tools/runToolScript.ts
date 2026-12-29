import type { ITerminalObservation } from '../timeline/timeline.ts';
import { runScript } from '../code/quickjs.ts';
import { invalid } from '../common/errors.ts';
import { imageResourceId, resourceImage } from '../resources/resources.ts';
import { ExecutionClock } from './clock.ts';
import { BACKGROUND_AFTER_MS, CodeScope, type ToolExecutor } from './executor.ts';
import { MORE_TOOLS_NAME, type ITool, type IToolListing, type IToolContext, type IToolText, type Tools } from './tools.ts';

/*
编写一段 JavaScript 脚本，在脚本中调用工具，中间结果保留在脚本中，只将最终需要的内容输出给你。适合两种情况：
- 需要调用多次，且下一步无需你查看结果后再判断，如对一批文件、网页、条目逐一做相同的处理；
- 工具的结果很长而你只需要其中一部分，如对搜索结果、命令输出、网页内容做筛选、汇总。
只调用一个工具、进行几个互不依赖的调用（在一次回复中同时发出多个调用即可），或每一步都需要查看结果后再决定的，不要用本工具。

- 仅用于调用工具：每次都是全新的环境，不能直接读写文件、访问网络或执行命令，这些操作均须通过 tools 调用工具完成。
- 脚本在 async 函数中执行，可以使用 await 和 return。调用工具的写法为 await tools.工具名({ 参数 })，返回值类型见下方的工具声明。
- 用 console.log 输出；return 的值也会输出，非字符串时转换为 JSON。输出中包含工具返回的图片时，图片附在结果之后供你查看。
- 脚本中的调用与直接调用相同：需要审批时会等待用户审批，用户拒绝时抛出 Error。
- 执行超过 ${backgroundSec} 秒会转为后台任务，完成后结果会送达给你。
**/
const runToolScriptDescription = (backgroundSec: number) => [
	"Write a JavaScript script that calls tools; intermediate results stay in the script and only what you finally need is printed for you. It suits two cases:",
	"- the same tool has to be called many times and the next step does not depend on you reading a result, such as doing the same thing to a batch of files, pages or entries;",
	"- a tool returns a lot and you only need part of it, such as filtering or summarising search results, command output or page content.",
	"Do not use this tool for a single call, for a few independent calls (just send them together in one reply), or when each step needs you to read the result before deciding.",
	"",
	"- It is only for calling tools: every run is a fresh environment that cannot read or write files, reach the network or run commands; all of that must go through tools.",
	"- The script runs in an async function, so await and return work. Call a tool as await tools.<toolName>({ ... }); the return types are in the tool declarations below.",
	"- Print with console.log; the return value is printed too, converted to JSON when it is not a string. When the output contains images returned by tools, they are attached after the result for you to look at.",
	"- Calls in a script behave like direct calls: when approval is needed it waits for the user, and a refusal throws an Error.",
	`- A run longer than ${backgroundSec} seconds becomes a background task, and the result reaches you when it finishes.`,
].join('\n');

const NAME = 'run_tool_script';
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** 纯 JS 最多执行多久（不算等工具结果的时间）。 */
const CPU_LIMIT_MS = 60 * 1000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
/** 一段脚本的结果最多附多少张图片。 */
const MAX_IMAGES = 10;

const DESCRIPTION = runToolScriptDescription(BACKGROUND_AFTER_MS / 1000);

export interface IRunToolScriptDependencies {
	readonly tools: Tools;
	readonly executor: ToolExecutor;
}

/** 执行脚本，脚本里可以调用这个成员能用的工具。依赖延后取得：工具列表和执行器要先包含这个工具才能创建。 */
export function createRunToolScriptTool(dependencies: () => IRunToolScriptDependencies): ITool {
	return {
		name: NAME,
		label: '用脚本调用工具',
		description: DESCRIPTION,
		parameters: {
			type: 'object',
			properties: {
				script: { type: 'string', description: 'The JavaScript script' },
				timeout_ms: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_MS, description: `Longest run time in milliseconds; when it is reached the script is terminated, whether or not it became a background task. Default ${DEFAULT_TIMEOUT_MS}, maximum ${MAX_TIMEOUT_MS}. Time spent waiting for approval does not count` },
			},
			required: ['script'],
			additionalProperties: false,
		},
		defaultPolicy: 'allow',
		approvable: false,
		background: true,
		describeListing: describeScript,
		describe(memberId) {
			const tools = dependencies().tools.available(memberId).filter(tool => tool.name !== NAME);
			return describeScript({ scripts: scriptDeclarations(tools), progressive: tools.filter(tool => tool.progressive).map(tool => [tool.name, '']) });
		},
		async execute(context, args) {
			const script = args['script'];
			if (typeof script !== 'string' || !script.trim()) throw invalid('script must not be empty');
			const timeoutMs = args['timeout_ms'] ?? DEFAULT_TIMEOUT_MS;
			if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
				throw invalid(`timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
			}
			if (!context.call) throw invalid(`${NAME} can only be called during a run`);
			const { tools, executor } = dependencies();
			const available = tools.available(context.memberId).filter(tool => tool.name !== NAME);

			// 脚本结束、超时、运行中止或任务取消时，中止脚本和它还没完成的调用。
			const controller = new AbortController();
			const onAbort = () => controller.abort(context.signal.reason);
			context.signal.addEventListener('abort', onAbort, { once: true });
			const clock = context.clock ?? new ExecutionClock();
			const stopTimer = new AbortController();
			void clock.after(timeoutMs, stopTimer.signal).then(() => {
				if (!stopTimer.signal.aborted) controller.abort(new Error(`Timed out (${timeoutMs / 1000} s)`));
			});
			const nested: IToolContext = { ...context, signal: controller.signal, clock, inScript: true };
			const scope = new CodeScope();
			const images = new ScriptImages();
			/** 脚本里的工具调用产生的系统提示；脚本结束后交给外层，在结果之后注入，不写进脚本正文。 */
			const notices: string[] = [];
			const terminals: ITerminalObservation[] = [];
			const functions = new Map(available.map(tool => [tool.name, async (toolArgs: Record<string, unknown>) => {
				const result = await executor.callInCode(nested, scope, tool.name, toolArgs);
				if (result.notices) notices.push(...result.notices);
				if (result.terminals) terminals.push(...result.terminals);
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
				return { ...content, ...(notices.length > 0 && { notices }), ...(terminals.length > 0 && { terminals }) };
			} finally {
				stopTimer.abort();
				context.signal.removeEventListener('abort', onAbort);
				controller.abort(new Error('The script has ended'));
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
		return `[Image ${number}${source ? `: ${source}` : ''}${number > MAX_IMAGES ? ' | Not attached' : ''}]`;
	}

	attach(output: string): IToolText {
		const ids = [...this.numbers.keys()];
		const omitted = ids.length - MAX_IMAGES;
		const note = omitted > 0 ? `\n\n[Attached the first ${MAX_IMAGES} images. Omitted ${omitted} more. Call the respective tools directly to view them.]` : '';
		return { text: output + note, images: ids.slice(0, MAX_IMAGES).map(resourceImage) };
	}
}

/** 脚本里的图片类型：模型接口的图片输入，加上说明来源的 source 和存图片的文件 path。 */
const TYPE_DECLARATION = "type InputImage = { type: 'input_image'; image_url: string; detail: 'auto'; source: string; path: string };";
const INPUT_IMAGE_DECLARATION = ['/** An image returned by a tool. image_url is a reference to the image whose content the script cannot read; source says where it came from, such as a local file path or a PDF path with a page number; path is the local file path, to be used when the file is needed (as an attachment, for example). Images printed with return or console.log are attached after the result for you to look at. */', TYPE_DECLARATION].join('\n');
/** 按工具的定义生成 TypeScript 风格的声明，让模型知道脚本里怎么调用、会返回什么。 */
export function scriptDeclarations(tools: readonly ITool[]): IToolListing['scripts'] {
	return tools.filter(tool => !tool.progressive && tool.name !== NAME && tool.name !== MORE_TOOLS_NAME).map(tool => [
		tool.name, `\t${tool.name}(args: ${declareType(tool.parameters, 1, false)}): Promise<${tool.returns ?? 'string'}>;`,
	]);
}

function describeScript({ scripts, progressive }: Pick<IToolListing, 'scripts' | 'progressive'>): string {
	const lines = [INPUT_IMAGE_DECLARATION, '', 'declare const tools: {', ...scripts.map(([, declaration]) => declaration), '};'];
	if (progressive.length > 0) lines.push(`// You can also call these tools; look up their parameters and return types with more_tools describe first: ${progressive.map(([name]) => name).join(', ')}`);
	return `${DESCRIPTION}\n\nTools available in the script:\n\`\`\`ts\n${lines.join('\n')}\n\`\`\``;
}

/** JSON Schema 写成 TypeScript 类型；comments 为 true 时字段的 description 写成注释。 */
export function declareType(schema: unknown, depth: number, comments = true): string {
	if (typeof schema !== 'object' || schema === null) return 'unknown';
	const { type, enum: values, anyOf, items, minItems, maxItems, properties, required } = schema as Record<string, unknown>;
	if (Array.isArray(values)) return values.map(value => JSON.stringify(value)).join(' | ');
	if (Array.isArray(anyOf) && anyOf.length) return anyOf.map(item => declareType(item, depth, comments)).join(' | ');
	if (Array.isArray(type)) return type.map(item => declareType({ ...schema, type: item }, depth, comments)).join(' | ');
	switch (type) {
		case 'string': return 'string';
		case 'integer':
		case 'number': return 'number';
		case 'boolean': return 'boolean';
		case 'null': return 'null';
		case 'array': {
			const item = declareType(items, depth, comments);
			return minItems === 1 && maxItems === 1 ? `[${item}]` : `Array<${item}>`;
		}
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
