/** 压缩指令和重问时的校验反馈。正文与对照注释放在一起，只有英文进入模型输入。 */
export const compactionPrompt = {
	/*
	【上下文压缩任务】本次不是正常对话，只输出压缩方案。
	在保留继续工作所需信息的前提下，显著缩短当前上下文。ops 中必须用实际可处理的内容编号完成至少一项 summarize 或 prune。通常让 memory 为空数组，只有记忆修改的方案会被整份拒绝。

	先按事项找出后续答复、决策、操作、验证或追溯责任所需的信息，再决定各组内容的去留。即使事项已完成，结论和依据仍可能有用。
	- 对正在推进或尚未完成的事项，以及后续仍需直接使用的文字或工具结果，保留原文，编号不列入 ops。
	- 信息仍有用但无需保留原文时，用 summarize。按需写明需求背景和约束、关键取舍及理由、实际结果、验证范围、失败原因和遗留问题。
	- 只有内容已无后续价值，或其中的有用信息已由整理后留下的原文或摘要完整覆盖，才用 prune。不能假定未提供的后文已有记录。
	**/
	taskHead: `[Context compaction task] Output only a compaction plan.
Substantially shorten the working context while preserving what you need to continue. In ops, use eligible content numbers for at least one summarize or prune operation. Normally return an empty memory array. Plans with only memory edits are rejected in full.

For each matter, first identify what you will need to answer questions, make decisions, act, verify results or trace responsibility. Even after work is complete, its outcome and rationale may still matter.
- Keep the original by leaving its number out of ops. Do this for ongoing work, unfinished items and any text or tool results you still need to use directly.
- Use summarize when the information still matters but you no longer need the original. Keep relevant goals and constraints, decisions and their reasons, results, what was verified, causes of failure and open issues.
- Use prune only if the content has no further value or all useful information in it is already covered by text or summaries that will remain after compaction. Never assume that later content you cannot see covers it.`,
	/*
	操作：
	- 用内容开头的内容编号指明要处理的内容：编号是一条单独的消息，从它到下一条编号之前的上下文内容都属于它，包括但不限于其中的思考、正文和工具调用；最后的任务说明不属于任何编号。
	- summarize 用一条摘要代替一条或多条内容，留在工作上下文中，与长期记忆分开。ids 为内容编号中的数字，summary 为摘要正文，keywords 为 1 到 10 个关键词。
	- prune 从工作上下文中直接移除整组内容，不留摘要。
	- 同一内容编号只能出现在一个操作中。
	- ids 只能写编号消息里方括号中的数字；不得写其他数字，多个编号间不存在必然的递增规律，不得按规律推测、补充或编造编号，也不能按差值推算或补齐下一个编号。编号冲突会使相关操作全部失效，多次编号错误会使整份方案被拒绝。
	- 摘要合计必须显著短于所替代和删除的内容。简短但重要的信息可保留原文，或与同一事项的其他内容一起摘要。
	- 关键词供日后查找被代替内容的原文：须原样取自被代替的内容（消息、工具调用及结果、你的输出），不取自思考；选择日后查找原文时会用到的具体词语，如文件名、函数名、命令、错误信息片段、ID、专有名词，不用泛化的词语。
	**/
	operations: `Operations:
- Use the content number at the start of the content to say which content to handle: the number is a message of its own, and the context content from it up to but not including the next number belongs to it, including but not limited to the thinking, text and tool calls in between; the task description at the end belongs to no number.
- summarize replaces one or more items with a single summary in your working context, separate from long-term memory. Put the content numbers in ids, the text in summary and 1 to 10 keywords in keywords.
- prune removes entire groups from the working context without a summary.
- The same content number may appear in only one operation.
- ids may only contain the numbers in square brackets in the content-number messages; do not write any other number. There is no regular step between the numbers, so do not infer, fill in or invent numbers from a pattern, and do not work out or fill in the next number from the gap. Conflicts invalidate all affected operations. Repeated numbering errors can invalidate the entire plan.
- The summaries together must be substantially shorter than the content replaced and deleted. Keep short, important items verbatim or summarize them with related material on the same matter.
- Keywords are for finding the original text later: they must be taken verbatim from the replaced content (messages, tool calls and their results, your output), never from thinking; pick the concrete words you would search for later, such as file names, function names, commands, fragments of error messages, IDs, proper nouns — not generic words.`,
	/*
	原则：
	- 摘要只写其所代替内容中的信息：摘要会放在被代替内容的原位置，代替多条时放在其中最早一条的位置。
	- 摘要中用「我」指代自己，用名字和 ID 指代其他成员。
	- 内容编号仅用于在本方案中指明要处理的内容，压缩后即失效，不得写入摘要；需要指代其他内容时，写明时间、人物、文件路径或事项名称。
	- 保持来源关系：他人提出的需求、约束和反馈，仍写为他人提出；自己的答复、承诺和已执行的操作，仍写为自己所为；工具结果仍写为工具返回。
	- 真人提出的原始需求、约束和验收标准，尽量保留原话。
	- 按事项拆分摘要，保留先后顺序和人物关系。写明有用的具体事实、数值、文件路径、命令及关键结果、错误信息和必要的原文片段。
	- 如果只有一段冗长的日志记载了失败原因，就用摘要留下原因，省去排查过程。纯噪音、重复记录和已无用的过时信息可直接删除。
	- 你用 update_plan 写下的计划，无需为保留计划而保留其原文：压缩后，未完成的计划会重新放入上下文。
	- 图片和文件的摘要应描述可见内容或文件用途，不得声称看到了不存在的信息。含图片的内容被摘要时，建议在摘要中记下图片的文件名或路径，便于回看。
	- 此前整理的摘要也按同样标准处理：同一事项的旧摘要与后续内容，在事项完成后可合并为一条；已完成事项的摘要可进一步精简，失去价值的可删除。重新摘要时，须保留旧摘要中仍有用的具体信息和原话。
	**/
	principles: `Principles:
- A summary contains only information from the content it replaces; it takes that content's place, and when it replaces several items it goes where the earliest of them was.
- In summaries, refer to yourself as "I", and to other members by name and ID.
- Content numbers only point at content within this plan and are void after compaction; never write them into a summary. When you need to refer to other content, write its time, the people involved, a file path or the name of the matter.
- Keep attribution: requirements, constraints and feedback from others stay attributed to them; your answers, commitments and actions you took stay attributed to you; tool results stay attributed to the tool.
- Where a human stated the original requirement, constraint or acceptance criteria, keep their wording as far as possible.
- Keep separate matters in separate summaries. Preserve chronology and relationships. Include useful facts, numbers, file paths, commands, key results, error messages and necessary verbatim excerpts.
- If a long, repetitive log contains the only record of why something failed, summarize that finding and omit the routine steps. You can prune noise, duplicates and obsolete details that no longer matter.
- A plan you wrote with update_plan does not need its original text kept for the plan's sake: after compaction, unfinished plans are put back into the context.
- Summaries of images and files should describe what is visible or what the file is for, and must not claim to have seen information that is not there. When content with images is summarized, note the image's file name or path in the summary so it can be found again.
- Earlier summaries follow the same standard: once a matter is finished, its old summary and later content may be merged into one; summaries of finished matters can be trimmed further, and ones that lost their value can be deleted. When re-summarizing, keep the still-useful concrete information and the original wording from the old summary.`,
	/*
	输出类型定义（所有字段均必填，不加其他字段）：Plan 的 ops 由 Summarize 或 Prune 组成，memory 由 MemoryAdd 或 MemoryReplace 组成。各项字段类型见下文。
	ops、每个 ids 数组和每条 summary 都非空。不要把记忆当日志。逐组复核准备 prune 的内容。若整份方案生效后会丢失仍有用的信息，改用 summarize 或保留原文。确认没有遗漏时，允许零摘要。
	示例仅说明结构。示例中 ids 里的 AAA、BBB 等表示内容编号。实际方案中，ids 里的值是本次上下文中真实存在且允许处理的内容编号，类型为正整数。操作数量和每项涉及的内容数量由实际内容决定，与示例无关。
	{"ops":[
	{"op":"summarize","ids":[AAA,BBB],"summary":"用户要求 CSV 采用不带 BOM 的 UTF-8。","keywords":["CSV","BOM"]},
	{"op":"summarize","ids":[CCC,DDD,EEE],"summary":"我修复了 client.ts 的超时问题。测试通过，尚未部署。","keywords":["client.ts"]},
	{"op":"prune","ids":[FFF,GGG]}
	],"memory":[]}
	只输出一个合法的 JSON 对象，顶层只能有 ops 和 memory 两个数组，都必填。不要调用任何工具，不要用 Markdown，不要写解释。
	**/
	output: `Schema (all fields required, no extras):
Plan = {"ops": (Summarize | Prune)[], "memory": (MemoryAdd | MemoryReplace)[]}
Summarize = {"op": "summarize", "ids": integer[], "summary": string, "keywords": string[]}
Prune = {"op": "prune", "ids": integer[]}
MemoryAdd = {"op": "memory_add", "text": string}
MemoryReplace = {"op": "memory_replace", "old_text": string, "new_text": string}
ops, ids and summary must be nonempty. Never use memory as a log. Review each prune. Keep or summarize useful facts the plan would lose. Zero summaries are fine if nothing useful is lost.

Example (structure only). AAA, BBB, etc. in ids represent content numbers. Actual ids are positive integers from eligible content-number messages in this context. Operation counts and group sizes depend on the content, not the example.
{"ops":[
{"op":"summarize","ids":[AAA,BBB],"summary":"The user wants CSV in UTF-8 without a BOM.","keywords":["CSV","BOM"]},
{"op":"summarize","ids":[CCC,DDD,EEE],"summary":"I fixed a timeout in client.ts. Tests passed; deployment is pending.","keywords":["client.ts"]},
{"op":"prune","ids":[FFF,GGG]}
],"memory":[]}
Return only one valid JSON object. Its only top-level fields are the required arrays ops and memory. Do not call any tool. No Markdown or explanations.`,

	toolNotRun: 'No tool may be called in this compaction task, so nothing was run.',
	lowReduction: (freed: number, after: number) => `Your proposal would reduce the context by only about ${freed}%, leaving it at about ${after}% of the window. Much of the eligible content remains untouched. The proposal is on hold. Compact more old summaries of completed work, old tool output and content no longer needed verbatim.`,
	previousReduction: (freed: number, after: number) => `- The previous compaction reduced the context by only about ${freed}%, leaving it at about ${after}% of the window. Next time, please compact more old summaries of completed work, old tool output and content no longer needed verbatim, leaving enough room for further work.`,
	retryHead: 'The last attempt did not meet the requirements, and none of it was carried out:',
	/*
	上份方案只有 ${count} 项长期记忆操作，未执行，原输出未附上。顶层只能有 ops 和 memory 两个数组。请用可处理的真实内容编号，在 ops 中至少给出一项 summarize 或 prune。优先整理已完成事项、旧摘要和重复的工具输出。本次禁止修改长期记忆，必须输出 "memory": []。
	**/
	retryWithoutMemory: (count: number) => `The previous plan contained only ${count} long-term memory edits. It was rejected and its output is omitted. Return only the two top-level arrays ops and memory. Use eligible content numbers for at least one summarize or prune operation in ops. Prioritize finished work, old summaries and repeated tool output. Do not modify long-term memory this time. Return "memory": [].`,
	replayOmitted: 'The previous output is omitted. Regenerate the plan from the original context and the issues below.',
	retryMemory: (max: number) => `If needed, include up to ${max} additions or replacements in memory. Otherwise return an empty array.`,
	retryTail: 'Output the complete corrected plan as one valid JSON object with only the ops and memory arrays. Do not call any tool. No Markdown fences or explanations.',

	scope: {
		counts: (included: number, eligible: number) => `This input includes ${included} numbered groups. ${eligible} are eligible for compaction.`,
		boundary: (boundary: number) => `- Content numbered ${boundary} and after it is recent content and must not be handled this time.`,
		leftOut: '- The context is too long, so only part of it is provided this time; more content follows it.',
		summaryShare: (share: string) => `- Earlier summaries already take about ${share} of the context length, more than a quarter: this time you must merge, trim or delete some of them.`,
	},
	memory: {
		heading: (max: number) => `Optional long-term memory edits (at most ${max} entries in memory):`,
		/*
		- 开头「# 你的记忆」是你自己记录的长期记忆，不会被压缩，由你维护。只有长期有效、以后还会反复用到、不应随当前任务结束而消失的内容才写进记忆，例如稳定的偏好、约定、分工、事实和教训；临时进度、一次性细节和短期结论留在摘要里。
		**/
		keep: '- The "# Your memory" section at the start is the long-term memory you wrote yourself, you maintain it, and it is not compacted. Write only content that remains valid long term, will be used repeatedly, and must survive the end of the current task, such as stable preferences, agreements, divisions of work, facts and lessons; leave task progress, one-off details and short-term conclusions to summaries.',
		ops: '- memory_add: append text to the end of memory. memory_replace: replace old_text in memory with new_text; old_text must match the current memory text exactly and appear only once; an empty new_text deletes it.',
		limit: (limit: number, hardLimit: number) => `- Memory is limited to ${limit} characters. You may go over for now, but after your edits it must not exceed ${hardLimit} characters; when over the limit you may also merge or trim existing memory.`,
		empty: 'Memory is currently empty.',
		same: (chars: number) => `The current memory is the same as the "# Your memory" section at the start, ${chars} characters.`,
		inNotice: (chars: number) => `The latest full memory is in the Memory section of the runtime update above (${chars} characters). Use that text for memory edits.`,
		current: (chars: number, text: string) => `Current memory (${chars} characters, this is authoritative):\n${text}`,
	},
	problems: {
		invalidJson: 'The output is not the required JSON format',
		refusal: 'The model declined to provide a compaction plan',
		toolCalled: (names: string) => `The output called tools (${names}); no tool may be called in this task`,
		noUsableContext: 'No summarize or prune operation can be applied',
		idsNeedNumbers: (count: number) => `Operations missing valid content numbers: ${count}`,
		notProcessable: (count: number) => `Ineligible content numbers in summarize or prune operations (${count})`,
		notExist: (count: number) => `Nonexistent content numbers in summarize or prune operations (${count})`,
		duplicated: (count: number) => `Content numbers repeated across conflicting operations (${count})`,
		redundant: (count: number) => `Redundant content numbers (${count})`,
		numberLimit: (total: number, missing: number) => `Plan rejected: ${total} redundant or nonexistent number occurrences (${missing} nonexistent). Use only eligible group numbers, once each`,
		numberList: (numbers: string, remaining: number) => `: ${numbers}${remaining ? ` (${remaining} more not shown)` : ''}`,
		emptySummary: (count: number) => `Empty summaries: ${count}`,
		invalidOps: (count: number) => `Invalid operations in ops (${count}). Only summarize and prune are allowed`,
		memoryPosition: (index: number) => `Memory edit ${index}`,
		invalidEdit: 'Use memory_add or memory_replace with exactly the required fields and types',
		memoryTooLong: (label: string, length: number, hardLimit: number) => `${label}: memory would hold ${length} characters after the change, over the limit of ${hardLimit}`,
		operationFailed: (label: string, message: string) => `${label}: ${message}`,
		missingCompaction: 'Missing compaction. Include at least one summarize or prune operation in ops',
		invalidStructure: 'Return exactly two arrays, ops and memory. Use "memory": [] when no edits are needed',
		memoryOnly: (count: number) => `No summarize or prune operation. The plan contains only ${count} long-term memory edits and cannot shorten the context`,
		memoryLimit: (count: number, max: number) => `There are ${count} proposed memory edits. The limit is ${max}. All memory edits are skipped`,
		memoryForbidden: 'Memory edits are disabled for this correction. Return an empty memory array',
		summariesUnhandled: (share: string) => `Earlier summaries take about ${share} of the context length, more than a quarter, but this plan handles none of them`,
		summariesNotShorter: 'The summaries in this plan are not substantially shorter than the content they replace and delete',
		listSeparator: ', ',
	},
};
