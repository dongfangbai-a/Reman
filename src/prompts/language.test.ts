import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { temporaryDirectory } from '../testing.ts';
import { en } from './en.ts';
import { DEFAULT_PROMPT_LANGUAGE, promptLanguage, readPromptLanguage, setPromptLanguage } from './language.ts';
import { zh } from './zh.ts';

/** 中文文案里不该出现在英文版里的字符：汉字、中文标点、全角符号。 */
const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

const withLanguage = (language: 'zh' | 'en', run: () => void) => {
	const before = promptLanguage();
	setPromptLanguage(language);
	try {
		run();
	} finally {
		setPromptLanguage(before);
	}
};

test('没有配置时默认英文；prompt.json 写 zh 时是中文；写错时回退默认并记原因', t => {
	const path = join(temporaryDirectory(t), 'prompt.json');
	assert.deepEqual(readPromptLanguage(path), { language: DEFAULT_PROMPT_LANGUAGE, problem: null });
	writeFileSync(path, '{"language":"zh"}\n');
	assert.deepEqual(readPromptLanguage(path), { language: 'zh', problem: null });
	writeFileSync(path, '{"language":"fr"}\n');
	const wrong = readPromptLanguage(path);
	assert.equal(wrong.language, DEFAULT_PROMPT_LANGUAGE);
	assert.match(wrong.problem ?? '', /zh 或 en/);
	writeFileSync(path, 'not json');
	assert.equal(readPromptLanguage(path).language, DEFAULT_PROMPT_LANGUAGE);
});

test('环境变量 REMAN_PROMPT_LANG 优先于 prompt.json，值不合法时回退并记原因', t => {
	const path = join(temporaryDirectory(t), 'prompt.json');
	writeFileSync(path, '{"language":"zh"}\n');
	const before = process.env['REMAN_PROMPT_LANG'];
	try {
		process.env['REMAN_PROMPT_LANG'] = 'en';
		assert.equal(readPromptLanguage(path).language, 'en');
		process.env['REMAN_PROMPT_LANG'] = 'de';
		const wrong = readPromptLanguage(path);
		assert.equal(wrong.language, DEFAULT_PROMPT_LANGUAGE);
		assert.match(wrong.problem ?? '', /REMAN_PROMPT_LANG/);
	} finally {
		if (before === undefined) delete process.env['REMAN_PROMPT_LANG'];
		else process.env['REMAN_PROMPT_LANG'] = before;
	}
});

test('英文文案的键和中文一一对应，且英文里没有中文', () => {
	assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
		const texts = [
		en.identity('Lin Zhou', 'M_TEST'),
		en.rules(false, false, false, false),
		en.rules(true, true, false, true),
		en.rules(false, false, true, true),
		en.rules(false, false, true, false),
		en.autonomyOn(true, true),
		en.autonomyOn(false, false),
		en.autonomyOff,
	];
	for (const text of texts) assert.doesNotMatch(text, CJK);
	// 名字是成员文件里的内容，可能是中文；模板本身不能有中文。
	assert.doesNotMatch(en.identity('', ''), CJK);
	// 参数为空时英文也不该冒中文，防止哪天加了默认值。
	assert.doesNotMatch(en.rules(false, true, false, false), CJK);
	assert.doesNotMatch(en.rules(true, false, false, false), CJK);
});

test('英文运行规则跟着开关走：提到群聊、时间和自主协作只在对应开关打开时出现；中文版同样', () => {
	const plain = en.rules(false, false, false, false);
	assert.doesNotMatch(plain, /manage_group/);
	assert.doesNotMatch(plain, /# Time/);
	assert.doesNotMatch(plain, /# Autonomous collaboration/);
	assert.match(en.rules(true, true, false, false), /manage_group/);
	assert.match(en.rules(true, true, false, false), /# Time/);
	assert.doesNotMatch(en.rules(true, true, false, false), /# Autonomous collaboration/);
	assert.ok(en.rules(true, false, true, true).includes(en.autonomyOn(true, true)));
	// 开着自主协作、但没有 manage-members 技能或 manage_group 工具时补说明。
	const missing = en.rules(false, false, true, false);
	assert.ok(missing.includes(en.autonomyOn(false, false)));
	assert.match(missing, /do not have the manage-members skill/);
	assert.match(missing, /do not have the manage_group tool/);
	assert.ok(!en.rules(true, false, true, true).includes('do not have the'));

	withLanguage('zh', () => {
		assert.doesNotMatch(zh.rules(false, false, false, false), /manage_group/);
		assert.match(zh.rules(true, true, false, false), /manage_group/);
		assert.match(zh.rules(true, true, false, false), /# 时间/);
		assert.doesNotMatch(zh.rules(true, true, false, false), /# 自主协作/);
		assert.ok(zh.rules(true, false, true, true).includes(zh.autonomyOn(true, true)));
		assert.ok(zh.rules(false, false, true, false).includes(zh.autonomyOn(false, false)));
	});
});

test('英文里固定术语只有一个说法，避免同义混用', () => {
	const all = en.rules(true, true, true, true) + en.identity('x', 'M_1');
	// 指「后台任务」时只用 background task。
	assert.doesNotMatch(all, /async task|background job/i);
	// 指「内容编号」时只用 content number。
	assert.doesNotMatch(all, /content id|item number/i);
	// 指「运行」时只用 run，不用 session。
	assert.doesNotMatch(all, /\bsession\b/i);
});

test('上下文里的标签也分语言：段落标题、内容编号、摘要、遗漏说明、无结果说明', () => {
	const enStrings = [
		en.prefix.memberProfileHeading, en.prefix.memberProfileIntro, en.prefix.memoryHeading, en.prefix.memoryIntro,
		en.number(1234), en.userInputSource, en.summaryHead('Jan 1, 10:00 to 11:00'), en.keywordsLine(['alpha', 'beta']),
		en.omission('Jan 1, 10:00 to 11:00', 3), en.toolNoResult, en.foreignReasoning,
	];
	for (const text of enStrings) assert.doesNotMatch(text, CJK);
	assert.equal(en.number(1234), '[content 1234]');
	assert.equal(en.userInputSource, 'User input:');
	assert.match(en.keywordsLine(['alpha', 'beta']), /^\nKeywords: alpha, beta$/);
	assert.equal(en.keywordsLine([]), '');

	// 中文版保持原样：内容编号的标签不能变，规则里引用的就是这个写法。
	assert.equal(zh.number(1234), '[内容编号 1234]');
	assert.equal(zh.userInputSource, '用户输入：');
	assert.match(zh.prefix.memberProfileHeading, /^# 成员设定$/);
	assert.match(zh.keywordsLine(['甲', '乙']), /^\n关键词：甲、乙$/);
});

test('运行环境和通讯录的标签也分语言，英文用逗号加空格、用引号包群名', () => {
	const enStrings = [
		en.environment.heading, en.environment.osLine('Linux'), en.environment.shellLine('bash', 'bash'),
		en.environment.hintLine('hint'), en.environment.workingDirectoryLine('/work'),
		en.environment.terminalsHeading, en.environment.terminalLine('T_1', 'main'), en.environment.bashPathHint,
		en.directory.heading, en.directory.intro, en.directory.groupsHeading, en.directory.directHeading, en.directory.none, en.directory.footer,
		en.directory.groupLabel('"team"', 'G_1'),
		en.directory.groupSummaryLine('"team" (G_1)', 'Alice (M_1, human)', true),
		en.directory.membersLine('Alice (M_1, human), you'),
		en.directory.memberLabel('Alice', 'M_1', ['human', 'you']),
		en.directory.kindHuman, en.directory.kindAi, en.directory.selfNote,
	];
	for (const text of enStrings) assert.doesNotMatch(text, CJK);
	assert.match(en.environment.workingDirectoryLine('/work'), /a new terminal also starts in the working directory/);
	assert.match(en.environment.workingDirectoryLine('/work'), /no need to cd to the working directory first/);
	assert.match(zh.environment.workingDirectoryLine('/work'), /新建 terminal/);
	assert.match(zh.environment.workingDirectoryLine('/work'), /不需要先 cd 到工作目录/);
	assert.equal(en.directory.listSeparator, ', ');
	assert.equal(en.directory.memberLabel('Alice', 'M_1', ['human']), 'Alice (M_1, human)');
	assert.equal(en.directory.groupSummaryLine('"team" (G_1)', 'Alice', false), '"team" (G_1), creator: Alice, not followed');
	assert.equal(en.directory.footer, 'The list above is the contact list, not a source line.');

	// 中文原样：顿号分隔、全角括号、群名用「」。
	assert.equal(zh.directory.listSeparator, '、');
	assert.equal(zh.directory.memberLabel('张三', 'M_2', ['真人']), '张三(M_2，真人)');
	assert.equal(zh.directory.groupLabel('「组」', 'G_2'), '「组」(G_2)');
});

test('shell 工具说明：命令在工作目录执行，不需要先 cd', () => {
	const zhDescription = zh.tools.shell.description(30, 3);
	const enDescription = en.tools.shell.description(30, 3);
	assert.match(zhDescription, /命令会在工作目录中执行，不需要先 cd 到工作目录/);
	assert.match(enDescription, /there is no need to cd to the working directory first/);
	assert.doesNotMatch(enDescription, CJK);
});

test('变动说明也只分语言：模型看到的是事实说明，英文里没有中文', () => {
	const enStrings = [
		en.changes.addedTools, en.changes.toolItem('browser', 'open pages'), en.changes.removedTools('browser'),
		en.changes.addedSkills, en.changes.skillItem('drafts', 'write drafts'), en.changes.removedSkills('drafts'),
		en.changes.sandboxOn('rules'), en.changes.sandboxOff,
		en.changes.shellChanged('bash', 'bash', ''), en.changes.workingDirectory('/work'),
		en.changes.timeOn, en.changes.timeOff,
		en.changes.groupJoined('"team" (G_1), creator: Alice', 'Alice'), en.changes.groupMemberAdded('Bob'),
		en.changes.groupMemberLeft('Bob'), en.changes.groupChanged('"team" (G_1)', 'Members added: Bob'),
		en.changes.groupGone('"team" (G_1)'), en.changes.contactsAdded('Bob (M_2, human)'), en.changes.contactsRemoved('Bob'),
	];
	for (const text of enStrings) assert.doesNotMatch(text, CJK);
	assert.equal(en.changes.toolItem('browser', 'open pages'), '- browser: open pages');
	assert.equal(en.changes.partSeparator, '; ');
	// 中文用顿号分隔列表、分号分隔分句。
	assert.equal(zh.changes.toolItem('browser', '打开网页'), '- browser：打开网页');
	assert.equal(zh.changes.partSeparator, '；');
});

test('条目描述也只分语言：消息、群聊事件、后台任务、定时、终端事件', () => {
	const enStrings = [
		en.describe.externalSource('ci', 'body'), en.describe.forwarded('ci'),
		en.describe.groupLabel('team', 'G_1'), en.describe.sentDirect('Bob (M_2)'),
		en.describe.groupMessage('Group chat "team" (G_1)', 'Bob (M_2) [you]', 'all'),
		en.describe.receivedDirect('Bob (M_2)', undefined), en.describe.receivedDirect('Bob (M_2)', 'forwarded'),
		en.describe.groupMessage('Group chat "team" (G_1)', 'Bob (M_2)', ['Alice (M_1) [you]'], 'ci'),
		en.describe.memberLabel('Bob', 'M_2'), en.describe.unknownMember, en.describe.viewerMarker, en.describe.actorUser,
		en.describe.attachmentLine(1, 'a.png', true, '2 kB', '/tmp/a.png'),
		en.describeEvents.groupAdded('Alice', 'group'), en.describeEvents.groupRestored('group'),
		en.describeEvents.taskHead('B_1', 'shell'), en.describeEvents.taskRemaining(2, 'B_2 (shell)'),
		en.describeEvents.taskCompleted('head', '', 'out'), en.describeEvents.taskFailed('head', '', 'out'),
		en.describeEvents.stoppedInterrupted, en.describeEvents.beforeCancelled,
		en.describeEvents.taskStoppedKept('head', 'how', '', 'before', 'out'),
		en.describeEvents.taskStoppedLost('head', 'how', ''), en.describeEvents.taskStoppedNone('head', 'how', '', 'before'),
		en.describeEvents.reminderFired('R_1'), en.describeEvents.reminderTime('Jan 1 06:00', 'UTC', ''),
		en.describeEvents.reminderRepeat('daily 06:00', 'Jan 2 06:00'), en.describeEvents.reminderOnce, en.describeEvents.reminderNote,
		en.describeEvents.terminalReleasedWithRequest('T_1', 'why'), en.describeEvents.terminalDeclined('T_1', undefined),
		en.describeEvents.terminalExited('before', '0'), en.describeEvents.terminalClosedByUser('before'),
		en.describeEvents.terminalClosedByMember('before', 'Bob (M_2)'),
	];
	for (const text of enStrings) assert.doesNotMatch(text, CJK);
	// 引用的写法：中文用「」、英文用双引号；两者都保留 ID 的括号。
	assert.equal(zh.describe.groupLabel('讨论组', 'G_1'), '群聊「讨论组」(G_1)');
	assert.equal(en.describe.groupLabel('team', 'G_1'), 'Group chat "team" (G_1)');
	assert.equal(zh.describe.receivedDirect('张三(M_2)', undefined), '张三(M_2) 私聊你');
	assert.equal(en.describeEvents.taskHead('B_1', 'shell'), 'Background task B_1 (tool shell)');
});

test('压缩任务的中英文文案：都禁止调用工具，英文里没有中文', () => {
	for (const text of [en.compaction.taskHead, en.compaction.operations, en.compaction.principles, en.compaction.output, en.compaction.toolNotRun, en.compaction.retryHead, en.compaction.retryTail, en.compaction.problems.toolCalled('shell')]) {
		assert.doesNotMatch(text, CJK);
	}
	// 任务说明和重试指令都写明不要调用工具。
	assert.match(en.compaction.output, /Do not call any tool/);
	assert.match(zh.compaction.output, /不要调用任何工具/);
	assert.match(en.compaction.retryTail, /Do not call any tool/);
	assert.match(zh.compaction.retryTail, /不要调用任何工具/);
	// 工具调用的不合规说明带着工具名。
	assert.equal(en.compaction.problems.toolCalled('shell, send_message'), 'The output called tools (shell, send_message); no tool may be called in this task');
	assert.equal(zh.compaction.problems.toolCalled('shell、send_message'), '输出中调用了工具（shell、send_message）；这个任务不得调用任何工具');
});
