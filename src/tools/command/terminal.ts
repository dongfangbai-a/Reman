import { invalid, RuntimeError } from '../../common/errors.ts';
import { UNATTENDED_TAKEOVER } from '../../common/unattended.ts';
import type { ShellLocator } from '../../shells/shells.ts';
import type { ITerminalReading, Terminals } from '../../terminals/terminals.ts';
import type { DataProtection } from '../protection.ts';
import type { ITool, TaskDelivery } from '../tools.ts';
import { checkCommand, commandLanguage } from './commandApproval.ts';
import type { CommandParser } from './commandParser.ts';
import { refusedCommandReason } from './refusal.ts';

/*
操作交互式终端：新建终端、输入内容、读取输出，用户也能看到这些终端。用于需要交互或持续运行的程序（如开发服务器、REPL、ssh、会提问的安装脚本），或用户要求使用终端时。
- 新建终端的起始目录为工作目录。终端可与其他成员共用，知道终端 ID 即可操作。
- 每次调用在以下任一情况下返回：出现新输出后连续 idle_ms 无新输出；一直没有新输出时同样等满 idle_ms；程序退出。返回不影响程序，程序会继续运行。
- 调用超过 ${afterText}未返回时会转到后台继续执行，结束时结果会自动推送给你，在此之前可以结束本轮回复或处理其他事情。
- 要等的程序可能长时间没有任何输出时，把 background 设为 true。
- 程序需要运行较长时间时（如另一个命令行智能体、耗时的构建），不要反复读取：调用一次，并将 idle_ms 设为略大于程序中途停顿的时间。
- 使用完毕后，用 close 关闭终端。
- 遇到需要输入密码、验证码，或需要用户本人确认的提示时，不要猜测，也不要让用户把密码发给你：用 ask_user 请用户接管该终端自行输入，并写明需要用户做什么。用户操作期间你只能读取输出，调用会立即返回；用户交还终端后你会收到通知。
**/
const terminalDescription = (afterText: string) => `Operate interactive terminals: create one, type into it, read its output; the user can see these terminals too. Use it for programs that need interaction or keep running (a dev server, a REPL, ssh, an installer that asks questions), or when the user asks you to use a terminal.
- A new terminal starts in the working directory. Terminals can be shared with other members; anyone who knows the terminal ID can operate it.
- Each call returns when one of these happens: after new output, idle_ms passes with no further output; with no new output at all, the same idle_ms elapses; or the program exits. Returning does not affect the program, which keeps running.
- If a call does not return within ${afterText}, it continues in the background and the result is pushed to you when it finishes; until then you may end this reply or do other work.
- When the program you are waiting for may produce no output for a long time, set background to true.
- When a program needs to run for a long time (another command-line agent, a long build), do not poll it: call once, with idle_ms slightly larger than the program's pauses.
- When you are done with a terminal, close it with close.
- When a prompt needs a password, a verification code, or confirmation from the user in person, do not guess, and never ask the user to send you the password: use ask_user to ask the user to take over that terminal and type it themselves, saying what they need to do. While the user operates it you can only read the output, and calls return immediately; you are notified when the user hands the terminal back.`;

const formatWaitText = (terminalId: string, duration: string | undefined) => duration === undefined
	? `Terminal ${terminalId} pushes its next output or exit to you automatically. There is no need to call terminal on it again; do other work, or end this reply and wait. Ending this reply does not affect the background task. No need to run sleep or poll the task status repeatedly.`
	: `Terminal ${terminalId} pushes its next output or exit to you automatically, which ends this call: ${duration} of quiet after new output, or the program exiting (errors included). There is no need to call terminal on it again; do other work, or end this reply and wait. Ending this reply does not affect the background task. No need to run sleep or poll the task status repeatedly.`;

/**
 * 时间只管这一次调用什么时候返回，到时程序照常运行（终端要主动关闭才结束），和 shell 的 timeout_ms 不是一回事。
 * 一次调用最长等多久不给模型定：有这个参数，工具在模型眼里就是一个可以设定时长的等待手段，它一遍遍地调用来「再等一会儿」，
 * 设的值也不合适。调用等到输出告一段落为止，超过转后台的时间就转为后台任务，在后台最多等 TERMINAL_WAIT_MS：
 * 这是「最长多久回来看一次」，半小时够了。
 * idle_ms 默认 3 秒：2 秒时命令行智能体这类程序中途停顿一下调用就返回，成员拿到半截内容只能再读；再大则平常往终端里输入一条命令，输出结束后要等这么久才返回。
 * 一直没有新输出时也按 idle_ms 等，不单独等得更久：两种情形对成员是一回事，都是输入了内容、终端没有反应；等得越久它越晚知道。
 * 见设计文档「终端」的「长时间的等待」。
 */
export const TERMINAL_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_IDLE_MS = 3_000;
/**
 * idle_ms 的上限。不能和转后台的时间（30 秒）持平：两边同时到点时，这次调用是返回还是转后台就不确定了。
 * 留出的这 10 秒也是 background 的余量：它等完 idle_ms 自己转后台，总赶在执行器的 30 秒之前。
 * 再长的等待本来也该交给 background，让它转成后台任务去等。
 */
const MAX_IDLE_MS = 20_000;
/** idle_ms 的下限：比这更短连一次调度、管道刷新的抖动都盖不住，只会提前返回半截内容。 */
const MIN_IDLE_MS = 1_000;
const MAX_REQUEST_LENGTH = 200;
/** 同一次运行里对同一个终端连续只读不输入达到这么多次、程序还在跑，就提示改成等待一次。 */
const READS_BEFORE_HINT = 3;

/** 终端的状态和读到的输出；关闭终端时只返回一句说明。 */
interface ITerminalResult {
	readonly terminalId: string;
	readonly running: boolean;
	readonly exitCode: number | null;
	/** 用户接管了终端，这时只能读不能输入。 */
	readonly userControlling: boolean;
	/** 这次调用请了用户接管。 */
	readonly askedUser: boolean;
	readonly takeoverDeclined?: 'unattended';
	/** 等待期间终端被关闭了：user 是用户，否则是关闭它的成员 ID；没被关闭时是 null。 */
	readonly closedBy: string | null;
	/** 等待被中止了（运行停止），没等输出告一段落就返回。 */
	readonly interrupted: boolean;
	readonly output: string;
	/** 等待为什么结束：转为后台任务的写输出停了多久、等了多久，一直没有新输出的写等了多久；别的情况没有。 */
	readonly ended?: string;
	/** 转为后台任务的这次等待到时结束了：之后这个终端的新输出不会再自动推送。 */
	readonly expired?: boolean;
	/** 这个成员正在等这个终端的后台任务的编号；没有时不写。 */
	readonly waitingTask?: string;
	/** 这次输入的内容没有以回车结尾（见 endsWithoutEnter）；别的情况不写。 */
	readonly noEnter?: boolean;
}

/** 一次可能转为后台任务的等待：一个成员对一个终端最多一个。 */
interface IWait {
	readonly memberId: string;
	readonly terminalId: string;
	readonly idleMs: number;
	readonly mode: 'new' | 'screen';
	/** 这次输入的内容没有以回车结尾，转后台时的结果里也要写。 */
	readonly noEnter: boolean;
	/** 转后台之前这次调用已经读到的输出：它属于这次调用的结果，转后台时要接在说明里，不能丢。 */
	pendingOutput?: string;
	/** 最晚等到什么时刻。这个成员再调用这个终端时，顺延到那次调用之后的 maxWaitMs。 */
	deadline: number;
	/** 转为后台任务以后才有。 */
	taskId: string | undefined;
	/** 任务结束时结果怎么交给成员，等待结束时定下。 */
	delivery: TaskDelivery;
}

/**
 * backgroundAfterMs 是调用执行多久转为后台任务，和执行器用的是同一个值：转不了后台的调用（已经有后台任务在等这个终端、
 * 脚本里的调用）最多等到这么久。maxWaitMs 是转为后台任务的等待最多等多久。
 * notify 在成员的时间线里追加一条系统提示（不唤醒）：等待任务会怎样、不必反复读取这些话不写在工具结果里，
 * 接在终端画面后面会被模型当成终端里的内容。见设计文档「终端」的「长时间的等待」里的「系统提示」。
 */
export function createTerminalTool(
	terminals: Terminals, shells: ShellLocator, parser: CommandParser, protection: DataProtection, backgroundAfterMs: number, maxWaitMs: number,
	notify: (memberId: string, text: string, brief?: string) => void,
): ITool<ITerminalResult | string> {
	/** 输入执行时的当前目录：新建的终端是工作目录，已有的终端是它报出的当前目录。 */
	const directory = async (workingDirectory: string, args: Record<string, unknown>) => {
		const terminalId = args['terminal_id'];
		return typeof terminalId === 'string' ? terminals.currentDirectory(terminalId) : workingDirectory;
	};
	/** 在等的（可能转后台、或者已经转了的）等待，按成员和终端记；等待结束就去掉。 */
	const waits = new Map<string, IWait>();
	/** 按调用的参数找到它的等待：转后台、任务结束时执行器只带着参数来问。 */
	const waitsByArgs = new WeakMap<Record<string, unknown>, IWait>();
	/** 每次调用用的是哪个终端：没有自己的等待（搭着别人的等）时，转后台的提示也要写得出终端号。 */
	const callTerminals = new WeakMap<Record<string, unknown>, string>();
	/** 这次调用的结果之后要追加的系统提示；只作为内部元数据，不写进终端画面。 */
	const noticesByResult = new WeakMap<ITerminalResult, readonly string[]>();
	const closedResults = new Map<string, string>();
	const waitKey = (memberId: string, terminalId: string) => `${memberId}\n${terminalId}`;
	const afterText = durationText(backgroundAfterMs);
	const description = terminalDescription(afterText);
	/**
	 * 在后台执行的那次调用会怎样，接在开头那一句后面，写任务的实际数值。给模型的话里不说「等待转为后台任务」「唤醒」：
	 * 那是运行时里的说法，模型只认得工具调用、工具结果和收到的内容，所以说「调用转到后台继续执行」「结果推送给你」。
	 * 在后台继续的是这次调用，不是终端里的程序，所以写明这次调用什么时候结束；写明出错退出也算：模型反复查看，
	 * 一是怕中途出错没人发现，二是以为自己得留在这一轮里盯着，所以也要说明本轮回复结束不影响后台任务。
	 * 不写「请结束本轮回复」：成员可能还有别的事要做。不写最晚什么时候结束、收到结果后该做什么、怎样取消，
	 * 见设计文档「终端」的「长时间的等待」里的「系统提示」。
	 */
	const waitText = (wait: IWait) => formatWaitText(wait.terminalId, durationText(wait.idleMs));
	// 连着读了几次都很快返回，是 idle_ms 比程序中途的停顿短。这时要告诉它怎样得到一次真正的等待。
	const readsText = (terminalId: string) => `System notice: you have read terminal ${terminalId} ${READS_BEFORE_HINT} times in a row and the program is still running.\nIf you are waiting for it to finish, do not keep reading: call once more with background set to true, and that call moves to a background task after idle_ms; its result is pushed to you when new output appears or the program exits.`;

	return {
		name: 'terminal',
		label: '使用终端',
		description,
		parameters: {
			type: 'object',
			properties: {
				terminal_id: { type: 'string', description: 'ID of the terminal to operate; when omitted, a new terminal is created' },
				input: { type: 'string', description: 'Text to type; a newline means Enter. Control keys are written as JSON escapes, e.g. Ctrl+C is \\u0003 and Ctrl+D is \\u0004; when omitted, new output is read' },
				idle_ms: { type: 'integer', minimum: MIN_IDLE_MS, maximum: MAX_IDLE_MS, description: `How long output must pause, in milliseconds: after new output, that long with no further output counts as a pause and the call returns; with no new output at all, the same time elapsing also returns. It should be slightly longer than the program's own pauses: too short returns during a pause, too long waits that long after the program ends. Default ${DEFAULT_IDLE_MS}, maximum ${MAX_IDLE_MS}` },
				background: { type: 'boolean', description: `When true, if the terminal has no new output after idle_ms, this call becomes a background task: new output later, or the program exiting, is pushed to you, and until then you may end this reply or do other work. With no new output at all the background task waits at most ${durationText(maxWaitMs)}, then completes on its own and its result is pushed to you. If the program already exited, the result is returned directly` },
				output: { type: 'string', enum: ['new', 'screen'], description: 'new: output since the last read (default); screen: the whole screen as it is now, for full-screen programs such as top or vim' },
				close: { type: 'boolean', description: 'When true, close that terminal' },
				ask_user: { type: 'string', description: `When asking the user to take over the terminal, say what they need to do, e.g. "type the sudo password"; the web page shows it to the user. At most ${MAX_REQUEST_LENGTH} characters. You are notified when the user hands the terminal back` },
			},
			additionalProperties: false,
		},
		returns: '{ terminalId: string; running: boolean; exitCode: number | null; userControlling: boolean; askedUser: boolean; takeoverDeclined?: "unattended"; closedBy: string | null; interrupted: boolean; output: string; ended?: string; expired?: boolean; waitingTask?: string; noEnter?: boolean } | string',
		defaultPolicy: 'auto',
		enabledByDefault: false,
		autoPolicy: { label: '安全命令免审批', description: '新建终端时输入的查看类命令直接执行，向已有终端输入须审批；审批时可选择允许该终端中的所有输入' },
		// 转后台的是「等待」，不是程序：等得久的调用转为后台任务，等待结束时唤醒成员，见设计文档「终端」的「长时间的等待」。
		background: true,
		// 只关闭或只请用户接管的，照普通调用执行。这个成员已经有一个在等这个终端的，也不再转：
		// 一个成员对一个终端最多一个等待任务。
		staysForeground: (context, args) => {
			const terminalId = args['terminal_id'];
			// 这个成员已经有等待在这个终端上的：带不带 background 都搭上现有的等待，不产生第二个任务。
			if (typeof terminalId === 'string' && waits.has(waitKey(context.memberId, terminalId))) return true;
			// 要等它输出（background）的调用走转后台那条路：执行器要给它「现在就转」的机会，不能当成普通调用一次性跑完。
			if (args['background'] === true) return false;
			if (args['close'] === true || (typeof args['ask_user'] === 'string' && !args['input'])) return true;
			return false;
		},
		// 新建、读取和关闭不用审批。输入内容时，只有新建终端的第一条完整命令能按规则自动判断：
		// 往已有终端里输入，无法知道终端里正在运行什么，输入可能是在回答程序的提问，都要审批；
		// 用户审批时选了「这个终端里都允许」的除外。
		needsApproval: async (context, args) => {
			const input = args['input'];
			if (typeof input !== 'string' || !input || args['close'] === true) return undefined;
			const terminalId = args['terminal_id'];
			if (typeof terminalId === 'string') return terminals.trusts(terminalId, context.memberId) ? undefined : '向已有终端输入';
			if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(input)) return '输入含有控制字符';
			if (!/[\r\n]$/.test(input)) return '输入不是以回车结尾的完整命令';
			const options = { directory: context.workingDirectory, workingDirectory: context.workingDirectory, protection };
			return (await checkCommand(parser, shells.current(), input.replace(/[\r\n]+$/, ''), options)).reasons;
		},
		// 灾难级的命令不管审批方式，直接拒绝。往已有终端里输入时也检查。bash 整段一起看，前一行的 cd 对后一行也算；
		// 其他 shell 每一行单独看。
		refuseReason: async (context, args) => {
			const input = args['input'];
			if (typeof input !== 'string' || !input || args['close'] === true) return undefined;
			const language = commandLanguage(shells.current());
			const current = await directory(context.workingDirectory, args);
			const text = commandText(input);
			for (const line of language === 'bash' ? [text] : text.split('\n')) {
				const reason = await refusedCommandReason(parser, language, line, current);
				if (reason) return reason;
			}
			return undefined;
		},
		// 相对路径按终端现在的当前目录解析。
		protectedReasons: async (context, args) => {
			const input = args['input'];
			if (typeof input !== 'string' || !input || args['close'] === true) return [];
			const options = { directory: await directory(context.workingDirectory, args), workingDirectory: context.workingDirectory, protection };
			return (await checkCommand(parser, shells.current(), commandText(input), options)).protectedReasons;
		},
		execute: async (context, args) => {
			const terminalId = optionalString(args, 'terminal_id');
			const input = optionalString(args, 'input');
			const idleMs = idleOf(args);
			const wantedBackground = args['background'] === true;
			if (args['output'] !== undefined && args['output'] !== 'new' && args['output'] !== 'screen') throw invalid('output must be new or screen');
			const mode: 'new' | 'screen' = args['output'] === 'screen' ? 'screen' : 'new';
			if (args['close'] !== undefined && typeof args['close'] !== 'boolean') throw invalid('close must be true or false');
			if (args['background'] !== undefined && typeof args['background'] !== 'boolean') throw invalid('background must be true or false');
			const askUser = optionalString(args, 'ask_user')?.trim();
			if (askUser !== undefined && (!askUser || askUser.length > MAX_REQUEST_LENGTH)) throw invalid(`ask_user must say what the user needs to do, at most ${MAX_REQUEST_LENGTH} characters`);
			const { memberId } = context;

			if (args['close'] === true) {
				if (!terminalId) throw invalid('terminal_id is required when closing a terminal');
				// 它自己在等这个终端的后台任务随之结束，不另发结果、不唤醒（见下面的 delivery），在这里说一声。
				const waiting = waits.get(waitKey(memberId, terminalId));
				terminals.close(terminalId, { memberId });
				const text = waiting?.taskId ? `Closed terminal ${terminalId}. Background task ${waiting.taskId} ended with it.` : `Closed terminal ${terminalId}`;
				closedResults.set(text, terminalId);
				return text;
			}
			// 从这里到开始等待之间不让出：登记等待要赶在同时发出的另一个调用之前，见 ITool.staysForeground。
			const id = terminalId ?? terminals.create(memberId, context.workingDirectory).terminalId;
			callTerminals.set(args, id);
			if (context.trustTerminal) terminals.trust(id, memberId);
			if (input) terminals.input(id, input, { memberId });
			// 输入表示成员把终端拿回来自己用了，不再等用户接管；只读是边等边看，请求留着。
			// 放在输入之后：用户正占用时输入会被拒绝，这时它还在等，不该撤销。
			if (input && !askUser) terminals.cancelTakeover(id, memberId);
			const noEnter = !!input && endsWithoutEnter(input);
			const key = waitKey(memberId, id);
			const startedAt = Date.now();
			// 已经有一个在等这个终端的：这次照常读，最多等到转后台的时间，不再转；那个等待最晚结束的时刻从这次调用重新算。
			// 只顺延最晚的时刻，「输出停了多久」不重新算，它的 idle_ms 也不跟着这次调用改。
			const existing = waits.get(key);
			if (existing) existing.deadline = startedAt + maxWaitMs;
			const own: IWait | undefined = !existing && context.mayBackground
				? { memberId, terminalId: id, idleMs, mode, noEnter, deadline: startedAt + maxWaitMs, taskId: undefined, delivery: 'wake' }
				: undefined;
			if (own) {
				waits.set(key, own);
				waitsByArgs.set(args, own);
			}
			// 转不了后台的调用最多等到转后台的时间。只请用户接管、没有输入时不等新输出：接下来是用户操作，读一次现在的输出就返回。
			const until = startedAt + (askUser && !input ? 0 : backgroundAfterMs);
			// 运行停止、终端被关闭时也照常返回终端 ID 和读到的输出，之后还能找回这个终端。
			const options = { idleMs, deadline: () => own ? own.deadline : until, mode, signal: context.signal };
			let reading: ITerminalReading;
			try {
				reading = await terminals.waitAndRead(id, memberId, options);
				// background：第一次等待结束（输入后该出来的反应已经看到了）时程序还在跑，就现在转后台任务，不等 30 秒；
				// 自己接着等下一次输出。这次调用的结果只是一句说明，所以先把它读到的输出记在等待上，转后台时接进说明里。
				// 请用户接管的调用不转：接下来是用户操作，等多久由用户决定，转后台反而不对（接管请求要等任务结束才发出去）。
				if (wantedBackground && own && own.taskId === undefined && context.backgroundNow && !askUser
					&& !reading.interrupted && reading.closedBy === undefined && reading.info.status === 'running'
					&& reading.ended !== 'user' && reading.ended !== 'deadline') {
					own.pendingOutput = reading.output;
					// 30 分钟从转后台这一刻算，不是从调用开始算。
					own.deadline = Date.now() + maxWaitMs;
					context.backgroundNow();
					// 转后台以后等的是「下一次」输出：一直没有新输出不算告一段落，否则刚转过去就又结束了。
					reading = await terminals.waitAndRead(id, memberId, { ...options, untilOutput: true });
				}
			} finally {
				if (own && waits.get(key) === own) waits.delete(key);
			}
			const { info } = reading;
			const closedBy = reading.closedBy === undefined ? null : reading.closedBy === 'user' ? 'user' : reading.closedBy.memberId;
			const running = closedBy === null && info.status === 'running';
			const takeover = askUser && running ? terminals.requestTakeover(id, memberId, askUser) : undefined;
			const backgrounded = own?.taskId !== undefined;
			// 后台任务的结果怎么交给成员。它自己关的终端：不另发、不唤醒，关闭的结果里已经说了。用户接管了：进时间线但不唤醒，
			// 它已经记为在等这个终端，交还时会唤醒；接管时就唤醒，它只能得知用户在操作，交还时还要再唤醒一次。
			if (own) own.delivery = closedBy === memberId ? 'none' : reading.ended === 'user' ? 'noWake' : 'wake';
			// 连着只读了几次：输入过、这次等待转成了后台任务（正是要它这样做），都从头数。
			const reads = context.call ? terminals.countRead(id, memberId, context.call.runId, !input && !backgrounded) : 0;
			// 这次调用等的时候那个任务可能已经结束了，还在才算。
			const waitingTask = existing?.taskId && running && waits.get(key) === existing ? existing.taskId : undefined;
			const runId = context.call?.runId;
			// 只靠工具说明，较弱的模型往往还是一遍遍地看；连着只读了几次程序还在跑，就提示一次（同一次运行里对同一个终端最多一次）。
			// 提示不直接写时间线：由外层在结果之后追加系统提示，脚本里的调用由 run_tool_script 收集后交回外层。
			const notices: string[] = [];
			if (takeover === 'unattended' && context.inScript) notices.push(`Terminal ${id}: ${UNATTENDED_TAKEOVER}`);
			if (takeover === undefined && reads >= READS_BEFORE_HINT && running && info.controller === 'ai' && runId !== undefined && terminals.claimReadsHint(id, memberId, runId)) {
				// 已经有后台任务在等这个终端的：只说结果会在它结束时推送，不再叫它去设 background（那会搭上现有的等待）。
				notices.push(waitingTask ? `System notice: you have read terminal ${id} ${READS_BEFORE_HINT} times in a row and the program is still running.\nBackground task ${waitingTask} on this terminal pushes its result when it finishes; there is no need to keep reading.` : readsText(id));
			}
			const result: ITerminalResult = {
				terminalId: id, running, exitCode: info.exitCode, userControlling: info.controller === 'user',
				askedUser: takeover === 'requested',
				...takeover === 'unattended' && { takeoverDeclined: 'unattended' as const },
				closedBy, interrupted: reading.interrupted, output: reading.output,
				...backgrounded && reading.ended === 'idle' && { ended: `output paused for ${durationText(idleMs)}` },
				...reading.ended === 'silent' && { ended: `no new output for ${durationText(idleMs)}` },
				...backgrounded && reading.ended === 'deadline' && { ended: `waited ${durationText(Date.now() - startedAt)}`, expired: true },
				...waitingTask && { waitingTask },
				...noEnter && running && { noEnter },
			};
			if (notices.length > 0) noticesByResult.set(result, notices);
			return result;
		},
		// 转后台时就要给终端 ID（新建的终端，等待结束前成员要靠它找到这个终端）和到这时的输出；之后结束时只给这以后的。
		// 第一行和平常的结果一样，网页端从里面认终端 ID，状态里多一项「本次调用已转到后台」：不写的话这条结果单看和正常返回没有区别。
		// 输出后面不再接任何话：接在终端画面后面会被模型当成终端里的内容。之后会怎样追加一条系统提示。
		backgroundNotice: async (context, args, taskId) => {
			const wait = waitsByArgs.get(args);
			// 没有自己的等待（搭着同一个成员另一个调用的等待）：终端号从调用时记下的里取，照样写 terminal 自己的说明。
			const terminalId = wait?.terminalId ?? callTerminals.get(args);
			if (terminalId === undefined) return undefined;
			if (wait) wait.taskId = taskId;
			let status = 'running';
			let output = '';
			if (wait) {
				try {
					const reading = await terminals.readNow(terminalId, context.memberId, wait.mode);
					status = reading.info.status === 'running' ? 'running' : `exited with code ${Number(reading.info.exitCode)}`;
					// 转后台之前读到的（输入后那一段）和之后又出来的，都算这次调用的输出。
					output = (wait.pendingOutput ?? '') + reading.output;
				} catch (error) {
					// 终端恰好在这时被关闭了：任务马上结束，结果里会写明。
					if (!(error instanceof RuntimeError)) throw error;
				}
			} else {
				// 没有自己的等待（理论上不会走到，staysForeground 先拦住了）：只取状态，不推进读游标。
				// 别人的等待还没交付的输出不能在这里读掉。
				try {
					const info = terminals.get(terminalId);
					status = info.status === 'running' ? 'running' : `exited with code ${Number(info.exitCode)}`;
				} catch (error) {
					if (!(error instanceof RuntimeError)) throw error;
				}
			}
			// 这个成员在这个终端上还有别的后台任务在等：一并说明，免得以为只有刚转的这个。别的成员的看不到。
			const others = [...waits.values()]
				.filter(other => other !== wait && other.memberId === context.memberId && other.terminalId === terminalId && other.taskId !== undefined)
				.map(other => other.taskId!);
			const first = `Background task | ${taskId} | Tool terminal | Started\nTerminal: ${terminalId}`;
			notify(context.memberId, [first, ...others.map(other => `You also have background task ${other} waiting on this terminal.`), wait ? waitText(wait) : formatWaitText(terminalId, undefined)].join('\n'), `终端 ${terminalId} 的调用已转为后台任务 ${taskId}`);
			return {
				text: `[terminal ${terminalId}, ${status}${wait?.noEnter ? `, ${NO_ENTER_TEXT}` : ''}, this call moved to the background]\n${output || '(no output)'}`,
				images: [], terminals: [{ terminalId, state: status === 'running' ? 'running' : 'exited' }],
			};
		},
		taskDelivery: args => waitsByArgs.get(args)?.delivery ?? 'wake',
		taskStatus: taskId => {
			for (const wait of waits.values()) {
				if (wait.taskId === taskId) return { summary: `Waiting on terminal ${wait.terminalId}: ends after new output and ${durationText(wait.idleMs)} of quiet, or when the program exits`, returnsAt: wait.deadline };
			}
			return undefined;
		},
		format(result) {
			if (typeof result === 'string') {
				const terminalId = closedResults.get(result);
				closedResults.delete(result);
				return terminalId ? { text: result, images: [], terminals: [{ terminalId, state: 'closed' }] } : result;
			}
			const status = result.closedBy !== null
				? [result.closedBy === 'user' ? 'closed by the user' : `closed by member ${result.closedBy}`]
				: [
					result.running ? 'running' : `exited with code ${Number(result.exitCode)}`,
					...result.noEnter ? [NO_ENTER_TEXT] : [],
					...result.ended ? [result.ended] : [],
					...result.expired ? [`The wait ended at its limit; new output from terminal ${result.terminalId} is no longer pushed to you automatically.`] : [],
					...result.waitingTask ? [`the result is pushed automatically when background task ${result.waitingTask} finishes`] : [],
					...result.takeoverDeclined ? [UNATTENDED_TAKEOVER] : result.userControlling ? ['the user is operating it; you are notified when it is handed back'] : result.askedUser ? ['the user has been asked to take over; you are notified when it is handed back'] : [],
					...result.interrupted && result.running ? ['the wait was aborted; the command may still be running'] : [],
				];
			const text = `[terminal ${result.terminalId}, ${status.join(', ')}]\n${result.output || '(no output)'}`;
			const notices = noticesByResult.get(result);
			return { text, images: [], notices, terminals: [{ terminalId: result.terminalId,
				state: result.closedBy !== null ? 'closed' : result.running ? 'running' : 'exited' }] };
		},
	};
}

/**
 * 输入的内容没有以回车结尾时，结果第一行的状态里写的话。只说事实，不说「命令没有执行」：有的程序按单个键操作，不用回车。
 * 模型往终端里输入命令时会漏掉末尾的换行，命令只是打在提示符后面；不告诉它，它以为程序已经在运行，接着去等输出。
 */
const NO_ENTER_TEXT = 'the input did not end with Enter';

/** 输入的内容没有以回车结尾。含控制字符的不算：那是在按键（Ctrl+C、方向键），本来就不带回车。 */
function endsWithoutEnter(input: string): boolean {
	return !/[\r\n]$/.test(input) && !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(input);
}

/** 终端等待时长，如 500 ms、45 s、29 min 30 s。 */
function durationText(ms: number): string {
	if (ms < 1000) return `${ms} ms`;
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
	const value = args[name];
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw invalid(`${name} must be a string`);
	return value;
}

function idleOf(args: Record<string, unknown>): number {
	const value = args['idle_ms'] ?? DEFAULT_IDLE_MS;
	if (typeof value === 'number' && Number.isInteger(value) && value >= MIN_IDLE_MS && value <= MAX_IDLE_MS) return value;
	throw invalid(`idle_ms must be an integer between ${MIN_IDLE_MS} and ${MAX_IDLE_MS}; to wait longer, use background`);
}

/** 输入里的命令：回车都换成换行，去掉其他控制字符。 */
function commandText(input: string): string {
	return input.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
}
