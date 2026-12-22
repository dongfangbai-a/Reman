/**
 * 提示词语言。模型可见的文案（系统提示词、上下文标签、工具描述、回喂给模型的错误）按语言取一份：
 * 英文是默认文案，中文是逐条对应的翻译。开关放在数据目录的 prompt.json（`{"language":"zh"}`），
 * 也可以用环境变量 REMAN_PROMPT_LANG 覆盖（评测时方便）。默认英文，读不出来或值不认识时用英文，
 * 并把原因记下来给网页端显示，不静默吞掉（和 terminals.json 一样）。
 */
import { existsSync, readFileSync } from 'node:fs';

export type PromptLanguage = 'zh' | 'en';

export const PROMPT_LANGUAGES: readonly PromptLanguage[] = ['zh', 'en'];
export const DEFAULT_PROMPT_LANGUAGE: PromptLanguage = 'en';

/** 进程内当前语言。启动时按配置设一次；测试里可以随时改，改完要还原。 */
let current: PromptLanguage = DEFAULT_PROMPT_LANGUAGE;

export function promptLanguage(): PromptLanguage {
	return current;
}

export function setPromptLanguage(language: PromptLanguage): void {
	current = language;
}

/** 按当前语言二选一。模型可见的短文案直接写成 msg('中文', 'English')，长段落在各自的语言文件里。 */
export function msg(zh: string, en: string): string {
	return current === 'en' ? en : zh;
}

/** 读配置：环境变量优先，其次是 prompt.json。文件不存在时用默认值。 */
export function readPromptLanguage(settingsPath: string | undefined): { readonly language: PromptLanguage; readonly problem: string | null } {
	const fromEnv = (process.env['REMAN_PROMPT_LANG'] ?? '').trim().toLowerCase();
	if (fromEnv) {
		if (isPromptLanguage(fromEnv)) return { language: fromEnv, problem: null };
		return { language: DEFAULT_PROMPT_LANGUAGE, problem: `REMAN_PROMPT_LANG 只能是 zh 或 en，现在是 ${fromEnv}` };
	}
	if (!settingsPath || !existsSync(settingsPath)) return { language: DEFAULT_PROMPT_LANGUAGE, problem: null };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { language: DEFAULT_PROMPT_LANGUAGE, problem: `prompt.json 读不出来：${reason}` };
	}
	const value = typeof parsed === 'object' && parsed !== null ? (parsed as { language?: unknown }).language : undefined;
	if (value === undefined) return { language: DEFAULT_PROMPT_LANGUAGE, problem: null };
	if (typeof value === 'string' && isPromptLanguage(value.trim().toLowerCase())) {
		return { language: value.trim().toLowerCase() as PromptLanguage, problem: null };
	}
	return { language: DEFAULT_PROMPT_LANGUAGE, problem: `prompt.json 的 language 只能是 zh 或 en，现在是 ${JSON.stringify(value)}` };
}

export function isPromptLanguage(value: string): value is PromptLanguage {
	return (PROMPT_LANGUAGES as readonly string[]).includes(value);
}

/**
 * 模型可见文案的形状。zh 和 en 都实现这个接口：漏一条键、多一条键都编译不过，
 * 这就是两份文案一一对应的保证（比 typeof zh 稳，不会被字面量类型顶住）。
 * 以后加语言只需要再实现一份。
 */
export interface IPromptText {
	/** 开发者消息开头的身份：名字和成员 ID 来自成员文件，原样带进来。 */
	identity(name: string, memberId: string): string;
	/** 运行规则。canWatch 是有没有 manage_group：有才提关注群聊，也用来判断自主协作时能不能建群聊。开着时间感知才说时间，开着自主协作才说自主协作。 */
	rules(canWatch: boolean, timeAware: boolean, autonomy: boolean, canCreateMembers: boolean): string;
	/** 自主协作开着时的授权提示词：按有没有 manage-members 技能、有没有 manage_group 工具拼出来；rules 里和变动说明共用。 */
	autonomyOn(canCreateMembers: boolean, canManageGroups: boolean): string;
	/** 自主协作关闭后追加的变动说明。 */
	autonomyOff: string;
	/** 开头那条用户消息里的段落标题与说明。网页端的标签不走这里。 */
	prefix: {
		memberProfileHeading: string;
		memberProfileIntro: string;
		memoryHeading: string;
		memoryIntro: string;
	};
	/** 内容编号这一行的标签，例如 [内容编号 1234]。 */
	number(contentNumber: number): string;
	/** 时间线里的旧 payload 解析不了时的占位。 */
	unreadable: string;
	/** 用户直接说的话在内容编号下面的来源行。 */
	userInputSource: string;
	/** 摘要开头一句，后面接原摘要正文。 */
	summaryHead(rangeText: string): string;
	/** 摘要末尾的关键词：整行，含开头的换行；没有关键词时是空串。 */
	keywordsLine(keywords: readonly string[]): string;
	/** 没放进上下文的内容的说明。 */
	omission(rangeText: string, count: number): string;
	/** 工具调用没有结果（运行中途停止）时回给模型的说明。 */
	toolNoResult: string;
	/** 运行停止时工具还没有开始执行。 */
	stoppedBefore: string;
	/** 运行停止时工具已经执行到一半。 */
	stoppedDuring: string;
	/** 别的模型产生的步骤，没有可带回的思考。 */
	foreignReasoning: string;
	/** 运行环境：操作系统、shell、工作目录、自己建的终端。 */
	environment: {
		heading: string;
		osLine(name: string): string;
		shellLine(label: string, syntax: string): string;
		hintLine(hint: string): string;
		workingDirectoryLine(directory: string): string;
		terminalsHeading: string;
		terminalLine(terminalId: string, title: string): string;
		bashPathHint: string;
	};
	/** 通讯录：关注的群聊、可私聊的成员。 */
	directory: {
		heading: string;
		intro: string;
		groupsHeading: string;
		directHeading: string;
		none: string;
		/** 通讯录列表末尾的说明，避免紧挨着的下一条内容被误认成来源行。 */
		footer: string;
		listSeparator: string;
		noteSeparator: string;
		quote(name: string): string;
		groupLabel(quotedName: string, groupId: string): string;
		groupSummaryLine(label: string, owner: string, watching: boolean): string;
		membersLine(names: string): string;
		memberLabel(name: string, memberId: string, notes: readonly string[]): string;
		kindHuman: string;
		kindAi: string;
		selfNote: string;
	};
	/** 运行环境变了时追加给模型的说明（只陈述事实）。给用户的概括另有一套，不走这里。 */
	changes: {
		addedTools: string;
		toolItem(name: string, summary: string): string;
		removedTools(names: string): string;
		addedSkills: string;
		skillItem(name: string, description: string): string;
		removedSkills(names: string): string;
		sandboxOn(rules: string): string;
		sandboxOff: string;
		shellChanged(label: string, syntax: string, hint: string): string;
		workingDirectory(directory: string): string;
		timeOn: string;
		timeOff: string;
		groupJoined(summary: string, members: string): string;
		groupMemberAdded(members: string): string;
		groupMemberLeft(members: string): string;
		groupChanged(label: string, parts: string): string;
		groupGone(label: string): string;
		contactsAdded(labels: string): string;
		contactsRemoved(labels: string): string;
		partSeparator: string;
	};
	/** 条目描述：消息、群聊事件、后台任务、定时、终端事件。上下文和查历史用同一套说法。 */
	describe: {
		externalSource(source: string, body: string): string;
		forwarded(source: string): string;
		groupLabel(name: string, groupId: string): string;
		sentDirect(peer: string): string;
		sentGroup(group: string, mentions: string): string;
		receivedDirect(sender: string, forwarded: string | undefined): string;
		receivedGroup(group: string, sender: string, forwarded: string | undefined, mentions: string): string;
		memberLabel(name: string, memberId: string): string;
		unknownMember: string;
		mentionAll: string;
		mentionYou: string;
		mentionSeparator: string;
		actorUser: string;
		attachmentLine(index: number, name: string, image: boolean, size: string, path: string): string;
		attachmentMissing(index: number, name: string): string;
	};
	/** 群聊事件、后台任务、定时、终端事件的说法。 */
	describeEvents: {
		groupAdded(actor: string, group: string): string;
		groupRemoved(actor: string, group: string): string;
		groupDissolved(actor: string, group: string): string;
		groupRestored(group: string): string;
		groupWatched(actor: string, group: string): string;
		groupUnwatched(actor: string, group: string): string;
		taskHead(taskId: string, toolName: string): string;
		taskRemaining(count: number, list: string): string;
		/** 没有任何后台任务了：此后无法再唤醒它，第一行末尾的括号说明。 */
		taskLast(): string;
		taskItem(taskId: string, toolName: string): string;
		taskCompleted(head: string, remaining: string, output: string): string;
		taskFailed(head: string, remaining: string, output: string): string;
		stoppedInterrupted: string;
		stoppedDeleted: string;
		stoppedByYou: string;
		stoppedByUser: string;
		beforeInterrupted: string;
		beforeCancelled: string;
		taskStoppedKept(head: string, how: string, remaining: string, before: string, output: string): string;
		taskStoppedLost(head: string, how: string, remaining: string): string;
		taskStoppedNone(head: string, how: string, remaining: string, before: string): string;
		reminderFired(reminderId: string): string;
		reminderTime(timeText: string, timeZone: string, late: string): string;
		reminderRepeat(repeat: string, next: string): string;
		reminderOnce: string;
		reminderNote: string;
		terminalReleasedWithRequest(terminalId: string, request: string): string;
		terminalReleasedAfterWaiting(terminalId: string): string;
		terminalReturned(terminalId: string): string;
		terminalDeclined(terminalId: string, request: string | undefined): string;
		terminalBeforeRequest(terminalId: string, request: string): string;
		terminalBeforeWaiting(terminalId: string): string;
		terminalExited(before: string, exitCode: string): string;
		terminalClosedByUser(before: string): string;
		terminalClosedByMember(before: string, member: string): string;
	};
	/** 压缩任务的四段说明。压缩会直接改上下文，措辞改动等于改压缩行为。 */
	compaction: {
		taskHead: string;
		operations: string;
		principles: string;
		output: string;
		/** 压缩不执行工具：第二次请求里给每个工具调用配的说明。 */
		toolNotRun: string;
		/** 第二次请求里运行时指令的开头和结尾：列出不合规的地方，并写明只输出 JSON 方案、不要调用任何工具。 */
		retryHead: string;
		retryWithoutMemory(count: number): string;
		replayOmitted: string;
		retryMemory(max: number): string;
		lowReduction(freed: number, after: number): string;
		previousReduction(freed: number, after: number): string;
		retryTail: string;
		scope: {
			counts(included: number, eligible: number): string;
			boundary(boundary: number): string;
			leftOut: string;
			summaryShare(share: string): string;
		};
		memory: {
			heading(max: number): string;
			keep: string;
			ops: string;
			limit(limit: number, hardLimit: number): string;
			empty: string;
			same(chars: number): string;
			current(chars: number, text: string): string;
		};
		/** 校验压缩方案时回给模型的问题说明。 */
		problems: {
			invalidJson: string;
			toolCalled(names: string): string;
			noUsableContext: string;
			idsNeedNumbers(count: number): string;
			notProcessable(count: number): string;
			notExist(count: number): string;
			duplicated(count: number): string;
			numberList(numbers: string, remaining: number): string;
			emptySummary(count: number): string;
			invalidOps(count: number): string;
			memoryPosition(index: number): string;
			invalidEdit: string;
			memoryTooLong(label: string, length: number, hardLimit: number): string;
			operationFailed(label: string, message: string): string;
			missingCompaction: string;
			invalidStructure: string;
			memoryOnly(count: number): string;
			memoryLimit(count: number, max: number): string;
			memoryForbidden: string;
			summariesUnhandled(share: string): string;
			summariesNotShorter: string;
			listSeparator: string;
		};
	};
	/** 工具面：计划与定时。 */
	tools: {
		plans: {
			noteHead: string;
			restored(updated: string, restored: string, minutes: number): string;
			itemsNotArray: string;
			tooMany(max: number, count: number): string;
			position(index: number): string;
			itemObject(position: string): string;
			textNotString(position: string): string;
			textEmpty(position: string): string;
			textTooLong(position: string, length: number, max: number): string;
			badStatus(position: string, allowed: string): string;
			statusSeparator: string;
			clearedByUser: string;
		};
		reminders: {
			description: string;
			action: string;
			reminderId: string;
			time: string;
			delay: string;
			timezone: string;
			repeat: string;
			weekDays: string;
			note(max: number): string;
			created: string;
			updated: string;
			saved(verb: string, reminder: string, until: string): string;
			cancelled(reminder: string): string;
			badAction: string;
			missingId: string;
			none: string;
			listHead(max: number): string;
			listItem(reminder: string): string;
			noteLine(note: string): string;
		};
		shell: {
			description(backgroundSec: number, earlySec: number): string;
			sandboxRules: string;
			sandboxDescription(rules: string): string;
			command: string;
			timeout(defaultMs: number, maxMs: number): string;
			earlyBackground(earlySec: number): string;
			outsideSandbox: string;
			errorTimeout(maxMs: number): string;
			errorWorkingDirectory(directory: string): string;
			errorSandboxRequired(reason: string): string;
			errorSandbox(message: string): string;
			errorSandboxExec(message: string): string;
			errorCommand: string;
			noOutput: string;
			commandInterrupted: string;
			timedOut: string;
			exitCode(code: number): string;
			signalTerminated(signal: string): string;
			violationLine(list: string): string;
			violationSeparator: string;
		};
		terminal: {
			description(afterText: string): string;
			terminalId: string;
			input: string;
			idleMs(defaultMs: number, maxMs: number): string;
			background(maxWait: string): string;
			output: string;
			close: string;
			askUser(max: number): string;
			errorOutput: string;
			errorClose: string;
			errorBackground: string;
			errorAskUser(max: number): string;
			errorTerminalId: string;
			errorString(name: string): string;
			errorIdleRange(min: number, max: number): string;
			noOutput: string;
			bracket(terminalId: string, status: string): string;
			backgroundBracket(terminalId: string, status: string, noEnter: string): string;
			noEnterText: string;
			running: string;
			exited(code: number): string;
			closedByUser: string;
			closedByMember(member: string): string;
			waitingTask(taskId: string): string;
			userOperating: string;
			askedUser: string;
			waitAborted: string;
			separator: string;
			durationMs(ms: number): string;
			durationSeconds(seconds: number): string;
			durationMinutes(minutes: number): string;
			durationMinutesSeconds(minutes: number, seconds: number): string;
			idleNoOutput(duration: string): string;
			/** 等后台任务时的那段说明：输出停止多久、程序退出时结束、结果会推送。duration 未给（没有自己的等待）时只说之后推送。 */
			waitText(terminalId: string, duration: string | undefined): string;
			/** 连续只读几次的提醒：程序还在跑，要等就设 background。 */
			readsHint(terminalId: string, times: number): string;
			/** 同上，但终端上已经有自己的后台任务在等：只说结果会推送，不叫它再设 background。 */
			readsHintWaiting(terminalId: string, times: number, taskId: string): string;
			/** 转为后台任务的第一句：任务号、终端号、还在运行。 */
			movedToBackground(taskId: string, terminalId: string): string;
			/** 这个终端上还有自己的另一个后台任务在等。 */
			otherTaskOnTerminal(taskId: string): string;
			/** 等待到时结束：此后新输出不再自动推送。 */
			expiredNotice(terminalId: string): string;
			/** 结果状态里的已等待时长。 */
			waitedFor(duration: string): string;
			taskSummary(terminalId: string, duration: string): string;
		};
		/** 工具自己没写转后台说明时的通用文案（shell、浏览器等）。 */
		background: {
			movedToBackground(soon: boolean, taskId: string): string;
			maxRuntime(duration: string): string;
			outputSoFar(lines: number): string;
			noOutputYet: string;
		};
		files: {
			pathHint: string;
			groupDescription: string;
			writeDescription(pathHint: string): string;
			path: string;
			content: string;
			overwrite: string;
			created(shown: string, lines: number, warning: string): string;
			alreadyExists(shown: string): string;
			overwritten(shown: string, before: number, after: number, warning: string): string;
			editDescription(pathHint: string): string;
			edits: string;
			oldText: string;
			newText: string;
			replaceAll: string;
			missing(shown: string): string;
			edited(shown: string, count: number, warning: string): string;
			where(index: number): string;
			errorPath: string;
			errorContent: string;
			errorOverwrite: string;
			errorEdits: string;
			errorOldText(where: string): string;
			errorNewText(where: string): string;
			errorReplaceAll(where: string): string;
			errorNotFound(where: string): string;
			errorNotUnique(where: string, count: number): string;
			errorNotFile: string;
			errorBinary: string;
		};
		viewImage: {
			description: string;
			paths(max: number): string;
			tooMany(max: number): string;
			errorPaths: string;
			errorUnsupported: string;
			errorNotFile: string;
			errorTooLarge(mb: number): string;
			errorMissing: string;
			label(path: string, index: number): string;
		};
		formatCheck: {
			invalid(kind: string, shown: string): string;
			position(message: string, line: number, column: number): string;
			lineNumber(index: number, reason: string): string;
		};
		readPdf: {
			description(maxPages: number): string;
			caveat: string;
			path: string;
			firstPage: string;
			lastPage(maxPages: number): string;
			includeImages: string;
			errorPathEmpty: string;
			errorFirstPage: string;
			errorLastPage: string;
			errorIncludeImages: string;
			errorNotFile(path: string): string;
			errorMissing(path: string): string;
			errorTooLarge(mb: number): string;
			errorTooMany(maxPages: number): string;
			errorProcess(stderr: string): string;
			errorTimeout(seconds: number): string;
			cancelled: string;
			header(path: string, pageCount: number, first: number, last: number): string;
			pageHeader(page: number, image: number | undefined): string;
			nextPage(page: number): string;
			truncated(chars: number): string;
			noText: string;
			label(path: string, page: number): string;
			errorEncrypted: string;
			errorCorrupt: string;
			errorNotPdf: string;
			errorRead(message: string): string;
			errorPageRange(pageCount: number): string;
		};
		sendMessage: {
			description: string;
			target: string;
			text: string;
			mentions: string;
			attachments(max: number): string;
			errorTarget: string;
			errorText: string;
			errorMentions: string;
			errorAttachments: string;
			errorTooMany(max: number): string;
			errorTargetId(name: string): string;
			sent(withAttachments: string): string;
			sentWithMentions(withAttachments: string, mentioned: string): string;
			attachmentsSuffix(count: number): string;
			mentioned(names: string): string;
			mentionedAll: string;
			noneMentioned: string;
			nameSeparator: string;
		};
		searchHistory: {
			description: string;
			keywords: string;
			match: string;
			conversation: string;
			sender: string;
			startTime(format: string): string;
			endTime(format: string): string;
			timezone: string;
			order: string;
			limit(defaultLimit: number, maxLimit: number): string;
			maxChars: string;
			imagesOnly: string;
			errorSender: string;
			errorTimeOrder: string;
			errorTimeZone(value: string): string;
			errorTimeFormat(key: string, format: string): string;
			errorKeywords: string;
			errorKeywordsMax(max: number): string;
			errorKeywordLength(max: number): string;
			errorEnum(key: string, values: string): string;
			errorLimit(max: number): string;
			errorImagesOnly: string;
			errorMaxChars: string;
			empty: string;
			zone(timeZone: string, offset: string | null): string;
			headerAll(total: number, shown: number, zone: string): string;
			headerSome(total: number, zone: string): string;
			omittedNote(count: number): string;
			entry(time: string, text: string): string;
			modelMessage(body: string): string;
			modelToolCall(body: string): string;
			toolResult(name: string, isError: boolean, body: string): string;
			errorUnsearchable(kind: string): string;
			valueSeparator: string;
			truncated(head: string, total: number): string;
		};
		manageGroup: {
			description: string;
			name: string;
			groupId: string;
			addMembers: string;
			removeMembers: string;
			errorAction(actions: string): string;
			errorName: string;
			errorGroupId(action: string): string;
			errorEmptyUpdate: string;
			errorMembers(key: string): string;
			summary(name: string, groupId: string, members: string): string;
			created(summary: string): string;
			left(name: string, groupId: string): string;
			updated(summary: string): string;
			dissolved(name: string, groupId: string): string;
			followChanged(watching: boolean, name: string, groupId: string): string;
			listSeparator: string;
		};
		manageMemory: {
			description(limit: number): string;
			action: string;
			text: string;
			oldText: string;
			newText: string;
			added: string;
			edited: string;
			deleted: string;
			errorText: string;
			errorOldText: string;
			errorNewText: string;
			errorAction: string;
			/** 修改没做：工具结果开头一句，后面接原因与当前全文。 */
			failed: string;
			/** 全文前的说明行。 */
			latestMemory: string;
			/** 当前已超上限：只能减少字数。 */
			overLimit(current: number, limit: number): string;
			/** 改完才超上限。 */
			wouldExceed(next: number, limit: number, current: number): string;
			notFound(): string;
			ambiguous(): string;
			emptyMemory(): string;
			textEmpty(): string;
			oldTextEmpty(): string;
		};
		readSkill: {
			description: string;
			name: string;
			emptyDescription: string;
			header: string;
			listHead: string;
			listNone: string;
			content(directory: string, content: string): string;
			errorName: string;
			errorNotConfigured(name: string, list: string): string;
			errorReadFailed(name: string, message: string): string;
			errorMissing(name: string): string;
		};
		updatePlan: {
			description(maxItems: number, maxLength: number): string;
			items: string;
			text(maxLength: number): string;
			status: string;
			cleared: string;
			allDone: string;
			updated: string;
		};
		manageBackgroundTasks: {
			description: string;
			action: string;
			taskId: string;
			errorTaskId: string;
			cancelledPending(taskId: string): string;
			cancelledWithOutput(taskId: string, output: string): string;
			cancelledNoOutput(taskId: string): string;
			errorAction: string;
			none: string;
			/** 连续查看几次后台任务后的系统提示；running 表示还有正在运行的任务。 */
			repeatedList(times: number, running: boolean): string;
			item(taskId: string, toolName: string, phase: string, duration: string, rest: string): string;
			phaseWaiting: string;
			phaseRunning: string;
			content(call: string): string;
			recentHead(lines: number): string;
			recentLine(line: string): string;
			recentEmpty: string;
			returnsBy(duration: string): string;
			returning: string;
			timesOutAfter(duration: string): string;
			timingOut: string;
		};
		browser: {
			description: string;
			actionDescription: string;
			url: string;
			newTab: string;
			ref: string;
			element: string;
			text: string;
			submit: string;
			key: string;
			values: string;
			direction: string;
			amount(max: number): string;
			width(min: number, max: number, def: number): string;
			height(min: number, max: number, def: number): string;
			fullPage: string;
			tab: string;
			script: string;
			seconds(max: number, def: number): string;
			protectedPath(path: string): string;
			approvalSite(url: string): string;
			approvalElement(element: string): string;
			closed: string;
			notOpen: string;
			errorAlreadyOpen: string;
			errorNoTab: string;
			noTabs: string;
			tabLine(index: number, total: number, title: string, url: string): string;
			untitled: string;
			noLogs: string;
			returnValue(text: string): string;
			imageLine(path: string): string;
			emptyPage: string;
			newErrors(count: number): string;
		};
		moreTools: {
			description: string;
			action: string;
			toolName: string;
			arguments: string;
			header: string;
			item(name: string, summary: string): string;
			attributesHead(name: string): string;
			paramsHead: string;
			returnType(type: string): string;
			errorName: string;
			errorAction: string;
			errorMissing(name: string): string;
			errorArgsJson: string;
			errorArgsObject: string;
		};
		registry: {
			errorNoTool(name: string): string;
			errorPolicyValues(name: string, values: string): string;
			errorPolicyOwner(name: string, owner: string): string;
			errorUnsupported(name: string): string;
			errorNoPolicies(name: string): string;
			errorMcpNotDefault(server: string): string;
			errorEnabled: string;
			errorJsonArgs: string;
			errorObjectArgs: string;
			unknownArgument(unknown: string, toolName: string, known: string): string;
			listSeparator: string;
		};
		runToolScript: {
			description(backgroundSec: number): string;
			script: string;
			timeout(defaultMs: number, maxMs: number): string;
			toolsHead: string;
			errorScript: string;
			errorTimeout(maxMs: number): string;
			errorOnlyInRun(name: string): string;
			errorScriptTimeout(seconds: number): string;
			errorScriptEnded: string;
		progressiveNote(tools: string): string;
		inputImageDeclaration: string;
		};
	};
}
