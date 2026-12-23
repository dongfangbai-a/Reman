import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addAi, temporaryDirectory, testModels, testRuntime } from '../testing.ts';
import { compactionPrompt } from './compactionPrompt.ts';
import { autonomyOff, autonomyOn, runtimeRules } from './rules.ts';

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

test('运行规则只使用英文', () => {
	const texts = [
		runtimeRules(false, false, false, false),
		runtimeRules(true, true, false, true),
		runtimeRules(false, false, true, true),
		runtimeRules(false, false, true, false),
		autonomyOn(true, true),
		autonomyOn(false, false),
		autonomyOff,
	];
	for (const text of texts) assert.doesNotMatch(text, CJK);
	// 参数为空时英文也不该冒中文，防止哪天加了默认值。
	assert.doesNotMatch(runtimeRules(false, true, false, false), CJK);
	assert.doesNotMatch(runtimeRules(true, false, false, false), CJK);
});

test('英文运行规则跟着开关走：提到群聊、时间和自主协作只在对应开关打开时出现', () => {
	const plain = runtimeRules(false, false, false, false);
	assert.doesNotMatch(plain, /manage_group/);
	assert.doesNotMatch(plain, /# Time/);
	assert.doesNotMatch(plain, /# Autonomous collaboration/);
	assert.match(runtimeRules(true, true, false, false), /manage_group/);
	assert.match(runtimeRules(true, true, false, false), /# Time/);
	assert.doesNotMatch(runtimeRules(true, true, false, false), /# Autonomous collaboration/);
	assert.ok(runtimeRules(true, false, true, true).includes(autonomyOn(true, true)));
	// 开着自主协作、但没有 manage-members 技能或 manage_group 工具时补说明。
	const missing = runtimeRules(false, false, true, false);
	assert.ok(missing.includes(autonomyOn(false, false)));
	assert.match(missing, /do not have the manage-members skill/);
	assert.match(missing, /do not have the manage_group tool/);
	assert.ok(!runtimeRules(true, false, true, true).includes('do not have the'));
});

test('英文里固定术语只有一个说法，避免同义混用', () => {
	const all = runtimeRules(true, true, true, true);
	// 指「后台任务」时只用 background task。
	assert.doesNotMatch(all, /async task|background job/i);
	// 指「内容编号」时只用 content number。
	assert.doesNotMatch(all, /content id|item number/i);
	// 指「运行」时只用 run，不用 session。
	assert.doesNotMatch(all, /\bsession\b/i);
});

test('运行规则按主题组织：记忆独立成节，后台任务和通讯录规则归到对应小节', () => {
	const rules = runtimeRules(true, false, false, false);
	const section = (title: string, next: string) => {
		const start = rules.indexOf(`# ${title}\n`);
		const end = rules.indexOf(`# ${next}\n`);
		assert.ok(start >= 0 && end > start, title);
		return rules.slice(start, end);
	};
	const how = section('How you work', 'Memory');
	assert.match(how, /When something is done and verified/);
	assert.doesNotMatch(how, /background task ID|Your memory is your own/);
	const memory = section('Memory', 'Using tools');
	assert.match(memory, /Your memory is your own long-term record/);
	assert.match(memory, /Memory is a record from earlier/);
	assert.match(memory, /Write to memory only what remains valid long term/);
	const background = section('Background tasks, terminal events and reminders', 'When to send a message');
	assert.match(background, /Only a tool call that returns a background task ID/);
	assert.match(background, /Background task results report the state of a task/);
	const users = section('Users and members', 'What the user says to you directly');
	assert.match(users, /The "# Contacts" section lists the members and group chats/);
	assert.match(users, /not a recipient list for the current content/);
	const direct = section('Direct messages and group chats', 'Content from external sources');
	assert.match(direct, /A message from another member carries a source line/);
	assert.doesNotMatch(direct, /You can have direct messages with other members/);
});

test('运行规则说明摘要、省略内容和恢复后的计划', () => {
	const rules = runtimeRules(false, false, false, false);
	assert.match(rules, /# Summaries and omitted content\n/);
	assert.match(rules, /Content omitted from the current context because there was too much of it is marked "Omitted content"/);
	assert.match(rules, /marked "Omitted content"; the original text is still kept and can be found with search_history/);
	assert.match(rules, /Plan \| Restored after compaction/);
});

test('旧配置和环境变量不再切换模型语言，成员原文和界面标签保留', async t => {
	const directory = temporaryDirectory(t);
	writeFileSync(join(directory, 'prompt.json'), '{"language":"zh"}');
	const before = process.env['REMAN_PROMPT_LANG'];
	process.env['REMAN_PROMPT_LANG'] = 'zh';
	t.after(() => {
		if (before === undefined) delete process.env['REMAN_PROMPT_LANG'];
		else process.env['REMAN_PROMPT_LANG'] = before;
	});
	const runtime = testRuntime(t, { dataDirectory: directory, models: testModels() });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, 'Rae');
	const tools = runtime.tools.available(memberId);
	assert.ok(tools.length > 0);
	for (const tool of tools) {
		const description = tool.describe?.(memberId) ?? tool.description;
		assert.doesNotMatch(JSON.stringify([tool.name, description, tool.parameters, tool.returns]), CJK, tool.name);
		if (tool.name === 'shell') assert.match(description, /no need to cd to the working directory first/);
	}
	assert.equal(runtime.tools.get('send_message')!.label, '发送消息');
	const preview = await runtime.runs.contextPreview(memberId);
	const input = JSON.stringify(preview.items.map(item => item.value));
	assert.match(input, /# Identity\\n- Name: Rae\\n- Member ID: M_/);
	assert.match(input, /# Memory\\n/);
	assert.match(input, /# Runtime environment/);
	assert.match(input, /# Contacts/);
	assert.match(input, /# Background tasks, terminal events and reminders/);
	assert.doesNotMatch(input, /# 工作方式|# 运行环境|# 通讯录/);
	runtime.timeline.appendUserInput(memberId, { text: '保留中文原文' });
	const latest = await runtime.runs.contextPreview(memberId);
	assert.match(JSON.stringify(latest.items), /User input:\\n保留中文原文/);
});

test('压缩指令和纠错反馈只用英文，明确禁止调用工具', () => {
	const { taskHead, operations, principles, output, retryHead, retryTail, problems, toolNotRun } = compactionPrompt;
	assert.doesNotMatch([taskHead, operations, principles, output, toolNotRun, retryHead, retryTail, problems.toolCalled('shell')].join('\n'), CJK);
	assert.match(output, /Do not call any tool/);
	assert.match(retryTail, /Do not call any tool/);
	assert.equal(problems.toolCalled('shell, send_message'), 'The output called tools (shell, send_message); no tool may be called in this task');
});
