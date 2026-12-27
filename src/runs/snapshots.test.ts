import { SHELL_SANDBOX_RULES } from './environment.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { join } from 'node:path';
import type { IModelClient, IModelRequest, IModelResponse } from '../models/client.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { addAi, isCompaction, openingOf, temporaryDirectory, testModels, testRuntime, timelineOf, withoutNumbers } from '../testing.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';
import { choosePosition, type ContextSnapshots } from './snapshots.ts';
import { ModelError } from '../models/client.ts';
import { ModelConfig } from '../models/config.ts';
import { scriptDeclarations } from '../tools/runToolScript.ts';
import { estimateTokens } from './tokens.ts';

/** 假的模型：按脚本返回，并记下每次请求。 */
class FakeModel implements IModelClient {
	readonly requests: IModelRequest[] = [];
	script: (request: IModelRequest) => IModelOutputItem[] | IModelResponse = () => [];

	async respond(request: IModelRequest): Promise<IModelResponse> {
		this.requests.push(request);
		await Promise.resolve();
		const result = this.script(request);
		return Array.isArray(result) ? { output: result, usage: undefined } : result;
	}
}

function say(text: string): IModelOutputItem {
	return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
}

/** 返回改成员文件的函数：配置这些技能，成员现在有的工具里去掉这些。 */
function configurer(runtime: Runtime, memberId: string) {
	const defaults = runtime.tools.list(memberId).filter(entry => entry.configurable && entry.enabled).map(entry => entry.name);
	return (skills: readonly string[], without: readonly string[]) => {
		runtime.memberFolders.update(memberId, { definition: { skills: [...skills], tools: defaults.filter(name => !without.includes(name)) } });
	};
}

function notices(runtime: Runtime, memberId: string) {
	return runtime.timeline.all(memberId).flatMap(item => item.kind === 'change_notice' ? [{ ...item.notice, wakes: item.wakes }] : []);
}

/** 请求看到的最后一条内容的正文。 */
function lastText(request: IModelRequest): string {
	return String((withoutNumbers(timelineOf(request.input)).at(-1) as Record<string, any>)['content'][0].text);
}

test('工具列表、运行环境和通讯录是快照：变动不改快照，和上一次请求比，在时间线末尾追加一条说明，不唤醒；去掉又加回来不算变动', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	runtime.skills.create('notes', '记笔记的方法', '# 笔记');
	runtime.skills.create('drafts', '写草稿的方法', '# 草稿');
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { skills: ['notes'] });
	const configure = configurer(runtime, host.memberId);
	const send = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	runtime.runs.start();
	await send('在吗');

	runtime.runs.pause(host.memberId);
	configure(['notes', 'drafts'], ['browser']);
	const group = runtime.groups.create(human.memberId, '项目组', [host.memberId]);
	const other = runtime.members.createHuman('李四');
	runtime.runs.resume(host.memberId);
	await send('还在吗');

	const [first, second] = model.requests;
	assert.deepEqual(second!.tools, first!.tools);
	assert.equal(openingOf(second!.input), openingOf(first!.input));
	const text = lastText(second!)!;
	assert.match(text, /browser is no longer available/);
	assert.match(text, /drafts: 写草稿的方法/);
	assert.ok(text.includes(`Group chat "项目组" (${group.groupId})`));
	assert.ok(text.includes(`- Can now message directly: 李四 (${other.memberId}, human)`));
	assert.equal(notices(runtime, host.memberId)[0]?.wakes, false);

	// 浏览器恢复后更正此前的停用说明，其他没有净变化的项目不重复提醒。
	configure(['notes'], ['browser']);
	configure(['notes', 'drafts'], []);
	await send('再问一次');
	assert.match(lastText(model.requests.at(-1)!)!, /tool browser, the opening of the context is current/);
	assert.deepEqual(model.requests.at(-1)!.tools, first!.tools);

	await send('最后一次');
	assert.equal(notices(runtime, host.memberId).length, 2);
	await runtime.close();
});

test('运行时变动：多类变化合为一条，保留权限、沙箱规则和开头快照', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	t.after(() => runtime.close());
	const { runs, timeline } = runtime;
	const { memberId } = addAi(runtime, '沈安', { tools: ['shell', 'browser'] });
	const send = async () => {
		timeline.appendUserInput(memberId, { text: '继续' });
		await runs.idle();
	};
	let enabled = false;
	t.mock.method(runtime.sandbox, 'effectivePlacement', () => ({ sandboxed: enabled }));
	t.mock.method(runtime.shells, 'current', () => enabled ? { kind: 'pwsh', label: 'PowerShell' } : { kind: 'bash', label: 'Bash' });
	runs.start();
	await send();
	const first = model.requests[0]!;
	assert.match(JSON.stringify(first.input[0]), /require no reply and assign no new task/);
	const directory = temporaryDirectory(t);
	runtime.skills.create('drafts', 'Write drafts', '# Drafts');
	enabled = true;
	runtime.memberFolders.update(memberId, { definition: {
		tools: ['shell'], skills: ['drafts'], workingDirectory: directory, timeAwareness: false,
	} });
	const { memberId: human } = runtime.members.createHuman('张三');
	const { groupId } = runtime.groups.create(memberId, '讨论', [human]);
	runtime.groups.setWatching(groupId, memberId, true, 'self');
	await send();
	const updates = notices(runtime, memberId);
	assert.equal(updates.length, 1);
	assert.equal(updates[0]!.wakes, false);
	const text = updates[0]!.text;
	assert.deepEqual(text.split('\n').filter(line => line.startsWith('## ')), ['## Tools and skills', '## Time awareness', '## Environment', '## Contacts']);
	assert.ok(text.startsWith('Runtime update\n\n## '));
	assert.ok(text.includes('- drafts: Write drafts'));
	assert.ok(text.includes('- browser'));
	assert.ok(text.includes(SHELL_SANDBOX_RULES));
	assert.ok(text.includes('PowerShell') && text.includes(directory));
	assert.ok(text.includes('Time awareness disabled. Existing timestamps show when earlier events occurred and do not indicate the current time.'));
	assert.ok(text.includes(`- Creator: 沈安 (${memberId}, AI) [you]\n- Following: Yes`));
	assert.ok(text.includes(`- Can now message directly: 张三 (${human}, human)`));
	assert.deepEqual(model.requests[1]!.input.slice(0, first.input.length), first.input);
	assert.deepEqual(model.requests[1]!.tools, first.tools);
	assert.equal(lastText(model.requests[1]!), text);
	runtime.plans.update(memberId, [{ text: '复核', status: 'pending' }], null);
	runtime.plans.clear(memberId);
	await send();
	assert.deepEqual(notices(runtime, memberId).map(item => item.text), [text, 'The user cleared your plan.']);
});

test('通讯录变动：区分群成员变化、私聊权限变化和自己不再在群内', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	t.after(() => runtime.close());
	const { groups, runs, memberFolders } = runtime;
	const { memberId: owner } = runtime.members.createHuman('张三');
	const { memberId: me } = addAi(runtime, '沈安', { directMessage: 'all' });
	const { memberId: old } = addAi(runtime, '林岚', { directMessage: 'all' });
	const { memberId: next } = addAi(runtime, '陈屿');
	const { groupId } = groups.create(owner, '项目组', [me, old]);
	const send = async () => {
		runtime.timeline.appendUserInput(me, { text: '继续' });
		await runs.idle();
	};
	runs.start();
	await send();
	groups.updateMembers(owner, groupId, [next], [old]);
	memberFolders.update(next, { definition: { directMessage: 'all' } });
	memberFolders.update(old, { definition: { directMessage: 'none' } });
	await send();
	groups.updateMembers(owner, groupId, [], [me]);
	await send();
	const [updated, removed] = notices(runtime, me);
	assert.ok(updated!.text.includes(`- Can now message directly: 陈屿 (${next}, AI)`));
	assert.ok(updated!.text.includes(`- Can no longer message directly: 林岚 (${old}, AI)`));
	assert.ok(updated!.text.includes(`Group chat "项目组" (${groupId})`));
	const roster = updated!.text.split('\n').find(line => line.startsWith('- Members:'))!;
	for (const label of [`张三 (${owner}, human)`, `沈安 (${me}, AI) [you]`, `陈屿 (${next}, AI)`]) assert.ok(roster.includes(label));
	assert.ok(removed!.text.includes(`You are no longer in group chat "项目组" (${groupId}).`));
});

test('上下文预览不生成、不存下快照：之后改了工具，下一次请求仍用新的', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const host = addAi(runtime, '沈安');
	const configure = configurer(runtime, host.memberId);
	runtime.runs.start();
	model.script = () => [say('好')];

	// 还没有快照时（刚启动、压缩之后都是这种状态）打开预览：不能顺手生成并存下，否则下一次请求会沿用这一刻的工具。
	await runtime.runs.contextPreview(host.memberId);
	configure([], ['browser']);
	runtime.timeline.appendUserInput(host.memberId, { text: '你好' });
	await runtime.runs.idle();

	const [request] = model.requests;
	assert.ok(request!.tools.every(tool => tool.name !== 'browser'), request!.tools.map(tool => tool.name).join(', '));
	assert.deepEqual(notices(runtime, host.memberId), []);
	// 沙箱检查结束后，预览的工具列表和请求实际带的一样（预览等沙箱检查，不会给出「没有沙箱」那版说明）。
	assert.deepEqual((await runtime.runs.contextPreview(host.memberId)).tools, request!.tools);
	await runtime.close();
});

test('升级旧工具清单时直接提供 view_image，并补上旧配置关闭的 search_history', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	t.after(() => runtime.close());
	const snapshots = snapshotsOf(runtime);
	const available = runtime.tools.available.bind(runtime.tools);
	const images = addAi(runtime, '明月', { tools: ['view_image', 'run_tool_script'] });
	const empty = addAi(runtime, '浮云', { tools: [] });
	const legacy = t.mock.method(runtime.tools, 'available', (id: string) => available(id)
		.filter(tool => id !== empty.memberId || tool.name !== 'search_history')
		.map(tool => tool.name === 'view_image' ? { ...tool, progressive: true } : tool));
	const more = (tools: IModelRequest['tools']) => tools.find(tool => tool.name === 'more_tools')!.description;
	assert.match(more(snapshots.prepare(images).tools), /- view_image:/);
	assert.doesNotMatch(more(snapshots.prepare(empty).tools), /- search_history:/);
	legacy.mock.restore();
	runtime.runs.start();
	for (const member of [images, empty]) {
		const { memberId } = member;
		const expected = runtime.tools.definitions(memberId);
		assert.deepEqual((await runtime.runs.contextPreview(memberId)).tools, expected);
		assert.match(more(expected), /- search_history:/);
		assert.doesNotMatch(more(expected), /- view_image:/);
		assert.equal(expected.some(tool => tool.name === 'view_image'), member === images);
		runtime.timeline.appendUserInput(memberId, { text: '继续' });
		await runtime.runs.idle();
		assert.deepEqual(model.requests.at(-1)!.tools, expected);
		assert.deepEqual(snapshots.prepare(member, { reusableTokens: 100_000 }).tools, expected);
		assert.deepEqual(notices(runtime, memberId), []);
	}
});

test('靠前整理可采用工具变动，单独换模型保留前缀并通知工具变动', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'a', contextWindow: 100_000 }, { model: 'b', contextWindow: 100_000 }]), modelClient: model, recentRatio: 0 });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const configure = configurer(runtime, host.memberId);
	const send = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	const names = (request: IModelRequest) => request.tools.map(tool => tool.name);
	// 第二次回复的时候去掉了修改文件（write_file、edit_file），回复报告的输入到了七成，运行结束时马上压缩，删掉第一次的问答。
	model.script = request => {
		if (isCompaction(request)) return [say(JSON.stringify({ ops: [{ op: 'prune', ids: [1] }], memory: [] }))];
		if (model.requests.length === 1) return [say('你好')];
		if (model.requests.length > 2) return [];
		configure([], ['files']);
		return { output: [say('在')], usage: { inputTokens: 75_000, cachedTokens: 0, outputTokens: 10 } };
	};
	runtime.runs.start();
	// 第一组足够长，第二次报告 7.5 万时按正常倍率校准，整理后回到七成以下。
	await send('你好'.repeat(14_000));
	await send('在吗');
	assert.ok(names(model.requests[1]!).includes('edit_file'));
	assert.ok(isCompaction(model.requests[2]!));
	await send('压缩之后');
	assert.deepEqual(model.requests.at(-1)!.tools, runtime.tools.definitions(host.memberId));
	assert.ok(!names(model.requests.at(-1)!).includes('edit_file'));

	const beforeSwitch = model.requests.at(-1)!;
	configure([], ['files', 'browser']);
	runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
	await send('换了模型');
	const switched = model.requests.at(-1)!;
	assert.equal(switched.model, 'b');
	assert.deepEqual(switched.tools, beforeSwitch.tools);
	assert.deepEqual(switched.input.slice(0, 2), beforeSwitch.input.slice(0, 2));
	assert.equal(switched.promptCacheKey, beforeSwitch.promptCacheKey);
	assert.match(lastText(switched)!, /browser is no longer available/);
	await runtime.close();
});

/** 完整的时间和到分钟的时间。 */
const FULL_TIME = /^Time: \d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z][a-z]{2} \([\w/]+, UTC[+-]\d{2}:\d{2}\)$/;
const MINUTE_TIME = /^Time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

/** 请求里张三私聊来的每条消息：正文和它前面那条编号消息里带的时间（没带时是 undefined）。 */
function received(request: IModelRequest): [string, string | undefined][] {
	const found: [string, string | undefined][] = [];
	let time: string | undefined;
	for (const raw of request.input) {
		const item = raw as Record<string, any>;
		if (item['role'] !== 'user' || !Array.isArray(item['content'])) continue;
		const text = String(item['content'][0].text);
		const number = /^\[content \d+\](?: (Time: [^\n]*))?$/.exec(text);
		if (number) { time = number[1]; continue; }
		const body = /^Direct message \| From 张三 \(\w+\) \| To 沈安 \(\w+\) \[you\]:\n([\s\S]*)$/.exec(text);
		if (body) found.push([body[1]!, time]);
	}
	return found;
}

test('时间：收到的内容写在编号后面；新成员收到第一条时写完整的，离最晚的一条满 10 分钟写到分钟的，换了一天写完整的；连着调用工具、运行开始时不写；写下的留在原处', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model, now: () => now });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const send = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	// 第三次请求调用工具，拿到结果时又过了 20 分钟：同一次运行里连着调用工具，没有新收到的内容，不写。
	model.script = () => {
		if (model.requests.length !== 3) return [say('好')];
		now += 20 * 60_000;
		return [{ type: 'function_call', call_id: 'c1', name: 'nothing', arguments: '{}' }];
	};
	runtime.runs.start();
	await send('一');
	now += 5 * 60_000;
	await send('二');
	now += 10 * 60_000;
	await send('三');
	now += 24 * 60 * 60_000;
	await send('四');
	// 暂停时收到的内容：收到时离上一条时间不到 10 分钟，不写；隔了 15 分钟才恢复，运行开始时也不补。
	runtime.runs.pause(host.memberId);
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '五');
	now += 15 * 60_000;
	runtime.runs.resume(host.memberId);
	await runtime.runs.idle();

	assert.equal(model.requests.length, 6);
	assert.doesNotMatch(openingOf(model.requests[0]!.input), /Time:/);
	const [[first, firstTime]] = received(model.requests[0]!) as [[string, string]];
	// 新成员：第一条消息带完整的时间。
	assert.equal(first, '一');
	assert.match(firstTime, FULL_TIME);
	// 5 分钟后不带；15 分钟后带到分钟的。
	assert.deepEqual(received(model.requests[1]!).at(-1), ['二', undefined]);
	const [third, thirdTime] = received(model.requests[2]!).at(-1)!;
	assert.equal(third, '三');
	assert.match(thirdTime!, MINUTE_TIME);
	assert.equal(received(model.requests[3]!).length, 3);
	// 换了一天：完整的时间。
	const [fourth, fourthTime] = received(model.requests[4]!).at(-1)!;
	assert.equal(fourth, '四');
	assert.match(fourthTime!, FULL_TIME);
	// 运行开始时不写时间：最后一条还是收到的「五」，不带时间。
	assert.deepEqual(received(model.requests[5]!).at(-1), ['五', undefined]);
	assert.match(lastText(model.requests[5]!), /五$/);
	// 每次请求都以上一次请求的全部输入开头：写下的时间留在原处，输出接在模型看到的同样的内容后面。
	for (let index = 1; index < 6; index++) {
		assert.deepEqual(model.requests[index]!.input.slice(0, model.requests[index - 1]!.input.length), model.requests[index - 1]!.input);
	}
	// 时间记在收到的内容上，模型输出和工具结果不带；以后读出来还是写下时的那一行。
	const timed = runtime.timeline.all(host.memberId).filter(item => item.time);
	assert.deepEqual(timed.map(item => [item.kind, item.time!.full]), [['message', true], ['message', false], ['message', true]]);
	assert.deepEqual(timed.map(item => item.time!.text), [firstTime, thirdTime, fourthTime]);
	await runtime.close();
});

test('时间感知：关了之后收到的内容不带时间，下次请求前追加说明；时间设置和模型切换保留 A，回到开头状态时更正', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'a' }, { model: 'b' }]), modelClient: model, now: () => now });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const send = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	const rules = (request: IModelRequest) => String((request.input[0] as Record<string, any>)['content'][0].text);
	const TIME_RULE = '# Time\nThe runtime provides the time from time to time: it is written after the content number of received content and is the moment that content was received. Not every item carries a time; the most recent content that has a time is the closest to now.';
	model.script = () => [say('好')];
	runtime.runs.start();
	await send('一');
	assert.ok(rules(model.requests[0]!).includes(TIME_RULE));
	assert.ok(runtime.members.get(host.memberId)!.timeAwareness);

	// 关掉：之后收到的不带时间，下次请求前说明；规则不改，开头不变，缓存不断。
	runtime.memberFolders.update(host.memberId, { definition: { timeAwareness: false } });
	assert.equal(runtime.members.get(host.memberId)!.timeAwareness, false);
	now += 30 * 60_000;
	await send('二');
	assert.deepEqual(received(model.requests[1]!).at(-1), ['二', undefined]);
	const off = 'Runtime update | Time awareness\nTime awareness disabled. Existing timestamps show when earlier events occurred and do not indicate the current time.';
	assert.equal(lastText(model.requests[1]!), off);
	assert.deepEqual(model.requests[1]!.input.slice(0, model.requests[0]!.input.length), model.requests[0]!.input);
	// 已经写下的时间不变。
	assert.match(received(model.requests[1]!)[0]![1]!, FULL_TIME);

	// 换模型保留原文和此前已通知的状态。
	runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
	now += 24 * 60 * 60_000;
	await send('三');
	assert.equal(rules(model.requests[2]!), rules(model.requests[0]!));
	assert.deepEqual(received(model.requests[2]!).at(-1), ['三', undefined]);

	// 开关回到 A 的状态时追加更正，新消息立即恢复时间标记。
	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'b' } } });
	await send('四');
	assert.match(lastText(model.requests[3]!)!, /time awareness, the opening of the context is current/);
	assert.equal(rules(model.requests[3]!), rules(model.requests[0]!));
	const [fourth, fourthTime] = received(model.requests[3]!).at(-1)!;
	assert.equal(fourth, '四');
	assert.match(fourthTime!, FULL_TIME);
	runtime.memberFolders.setModel(host.memberId, null, null);
	await send('五');
	assert.equal(rules(model.requests[4]!), rules(model.requests[0]!));
	assert.equal(notices(runtime, host.memberId).length, 2);
	await runtime.close();
});

test('开头：身份和规则是开发者消息，成员设定到通讯录是一条用户消息，运行环境里没有时间；后面是收到的内容，编号后面带着完整的时间', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	runtime.memberFolders.update(host.memberId, { prompt: '你负责订会议室。' });
	runtime.memories.write(host.memberId, '张三喜欢周五开会', true);
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();

	const input = model.requests[0]!.input as Record<string, any>[];
	assert.deepEqual([input[0]!['role'], input[1]!['role'], input[2]!['role'], input[3]!['role'], input.length], ['developer', 'user', 'user', 'user', 4]);
	assert.match(openingOf(input), /^# Member profile\n[\s\S]*你负责订会议室。\n\n# Your memory\n[\s\S]*张三喜欢周五开会\n\n# Runtime environment\n- Operating system: [^\n]+\n- Shell: [^\n]+; commands use [^\n]+ syntax\.\n(?:- In bash[^\n]+\n)?- Working directory: [^\n]+\.\n- Shell sandbox: Disabled\n\n# Contacts\n\n## Group chats\n/);
	assert.doesNotMatch(openingOf(input), /Shell commands run directly in this directory|Relative paths passed to write_file/);
	assert.match(input[0]!['content'][0].text, /^# Identity\n- Name: 沈安\n- Member ID: M_/);
	assert.doesNotMatch(openingOf(input), /Time:/);
	// 编号是一条单独的消息，时间写在编号后面；正文是下一条。
	assert.match(input[2]!['content'][0].text, /^\[content \d+\] Time: \d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z][a-z]{2} \([\w/]+, UTC[+-]\d{2}:\d{2}\)$/);
	assert.match(input[3]!['content'][0].text, /^[\s\S]*在吗$/);
	await runtime.close();
});

test('通讯录：每个群写群名和 ID、创建者、关注没有，下一行是成员，自己注明 [you]；然后是能私聊的成员', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const other = addAi(runtime, '北辰');
	const theirs = runtime.groups.create(human.memberId, '项目组', [host.memberId, other.memberId]);
	const own = runtime.groups.create(host.memberId, '小组', [human.memberId]);
	runtime.groups.setWatching(own.groupId, host.memberId, true, 'self');
	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '在吗');
	await runtime.runs.idle();

	// 同一时刻进群的按 ID 排，成员列表照群里的顺序写。两个 AI 成员默认不能私聊，能私聊的只有张三。
	const labels = new Map([[human.memberId, `张三 (${human.memberId}, human)`], [host.memberId, `沈安 (${host.memberId}, AI) [you]`], [other.memberId, `北辰 (${other.memberId}, AI)`]]);
	const membersOf = (groupId: string) => runtime.groups.get(groupId)!.members.map(membership => labels.get(membership.memberId)).join(', ');
	const opening = openingOf(model.requests[0]!.input);
	assert.equal(opening.slice(opening.indexOf('# Contacts')), [
		'# Contacts',
		'',
		'## Group chats',
		`- "项目组" (${theirs.groupId}) | Creator: 张三 (${human.memberId}, human) | Following: No`,
		`  Members: ${membersOf(theirs.groupId)}`,
		`- "小组" (${own.groupId}) | Creator: 沈安 (${host.memberId}, AI) [you] | Following: Yes`,
		`  Members: ${membersOf(own.groupId)}`,
		'',
		'## Direct contacts',
		`- 张三 (${human.memberId}, human)`,
	].join('\n'));
	await runtime.close();
});

test('运行时重启后上下文不变：开头一样，之前的输入原样留下，不因为重启追加时间', async t => {
	let now = Date.UTC(2026, 10, 5, 20, 0);
	const directory = temporaryDirectory(t);
	const open = (model: FakeModel) => new Runtime(join(directory, 'runtime.sqlite'), {
		dataDirectory: directory, ...runtimeDirectories(directory), portableGitDirectory: null, models: testModels(), modelClient: model, now: () => now,
	});
	const before = new FakeModel();
	before.script = () => [say('好')];
	const first = open(before);
	const human = first.members.createHuman('张三');
	const host = addAi(first, '沈安');
	first.runs.start();
	first.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '一');
	await first.runs.idle();
	await first.close();

	// 隔了 5 分钟重启，再收到一条：不到 10 分钟，不追加时间。
	now += 5 * 60_000;
	const after = new FakeModel();
	after.script = () => [say('好')];
	const second = open(after);
	second.runs.start();
	second.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, '二');
	await second.runs.idle();
	const previous = before.requests[0]!.input;
	const next = after.requests[0]!.input;
	assert.deepEqual(after.requests[0]!.tools, before.requests[0]!.tools);
	assert.deepEqual(next.slice(0, previous.length), previous);
	assert.match(lastText(after.requests[0]!), /二$/);
	await second.close();
});


test('停机修改成员文件后重启，已保存前缀和外部变动按各自规则处理', async t => {
	let runtime: Runtime;
	t.after(() => runtime.close());
	const directory = temporaryDirectory(t);
	const model = new FakeModel();
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), {
		...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testModels(), modelClient: model,
	});
	runtime = open();
	const member = addAi(runtime, '明月', { tools: [] });
	const folder = join(runtime.memberFolders.directory, member.name);
	const send = async () => {
		runtime.timeline.appendUserInput(member.memberId, { text: '继续' });
		await runtime.runs.idle();
		return model.requests.at(-1)!;
	};
	runtime.runs.start();
	const first = await send();
	await runtime.close();
	writeFileSync(join(folder, 'member.json'), JSON.stringify({ tools: ['shell'], timeAwareness: false }));
	writeFileSync(join(folder, 'memory.md'), '停机期间修改的记忆\n');
	runtime = open();
	runtime.runs.start();
	const next = await send();
	assert.deepEqual(next.tools, first.tools);
	assert.deepEqual(next.input[0], first.input[0]);
	assert.match(JSON.stringify(next.input[1]), /停机期间修改的记忆/);
	assert.deepEqual(next.input.slice(2, first.input.length), first.input.slice(2));
	assert.match(lastText(next), /New tools:[\s\S]*shell[\s\S]*Time awareness disabled/);
	await send();
	assert.equal(notices(runtime, member.memberId).length, 1);
});

test('别名往返及重启后跨供应商切换保留前缀、缓存键和待同步差异', async t => {
	let runtime: Runtime;
	t.after(() => runtime.close());
	const directory = temporaryDirectory(t);
	const model = new FakeModel();
	const models = new ModelConfig(() => ({
		defaultModel: { provider: 'gateway', model: 'a' },
		providers: [
			{ id: 'gateway', apiKey: 'test', baseUrl: 'http://127.0.0.1:1', models: [{ model: 'a' }, { model: 'b' }] },
			{ id: 'other', apiKey: 'test', baseUrl: 'http://127.0.0.1:2', models: [{ model: 'a' }] },
		],
	}));
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), {
		...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models, modelClient: model,
	});
	runtime = open();
	const { memberId } = addAi(runtime, '明月', { tools: [] });
	const send = async () => {
		runtime.timeline.appendUserInput(memberId, { text: '继续' });
		await runtime.runs.idle();
		return model.requests.at(-1)!;
	};
	runtime.runs.start();
	const first = await send();
	runtime.memories.write(memberId, '待同步的记忆', false);
	runtime.memberFolders.update(memberId, { definition: { tools: ['shell'] } });
	await send();
	const saved = runtime.db.get('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId);
	for (const [provider, name] of [['gateway', 'b'], ['gateway', 'a'], ['other', 'a']] as const) {
		if (provider === 'other') {
			await runtime.close();
			runtime = open();
			runtime.runs.start();
		}
		runtime.memberFolders.setModel(memberId, { provider, name }, null);
		const next = await send();
		assert.equal(next.model, name);
		assert.deepEqual(next.tools, first.tools);
		assert.deepEqual(next.input.slice(0, 2), first.input.slice(0, 2));
		assert.equal(next.promptCacheKey, first.promptCacheKey);
		assert.deepEqual(runtime.db.get('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId), saved);
		assert.equal(runtime.memories.stored(memberId)?.pending, 'member');
		assert.equal(runtime.memories.stored(memberId)?.known, '待同步的记忆');
		assert.equal(notices(runtime, memberId).length, 1);
	}
	assert.equal(runtime.db.get<{ provider: string }>('SELECT provider FROM model_requests ORDER BY request_id DESC LIMIT 1')?.provider, 'other');
});

function snapshotsOf(runtime: Runtime): ContextSnapshots {
	return (runtime.runs as unknown as { snapshots: ContextSnapshots }).snapshots;
}

test('整理额外开销逐块判断，含边界、强制边界和缺少已发依据', () => {
	const pending = [true, true, true];
	assert.deepEqual([5_000, 15_000, 18_000, 18_001].map(reusable => choosePosition(3, pending, [8_000, 3_000, 2_000], reusable)), [0, 1, 2, 3]);
	assert.equal(choosePosition(3, pending, [8_000, 3_000, 2_000], undefined), 3);
	assert.equal(choosePosition(2, pending, [18_000, 2_000, 90_000], undefined), 0);
	assert.equal(choosePosition(2, pending, [18_001, 2_000, 90_000], undefined), 1);
	assert.equal(choosePosition(3, [true, false, false], [10_000, 5_000, 5_000], 0), 0);
	assert.equal(choosePosition(3, [true, false, false], [10_001, 5_000, 5_000], 0), 3);
});

test('shell 直接定义、more_tools 说明和脚本声明与成员及沙箱状态无关', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const one = addAi(runtime, '明月', { tools: ['shell', 'run_tool_script'] });
	const directory = temporaryDirectory(t);
	const two = addAi(runtime, '浮云', { tools: ['shell', 'run_tool_script'], workingDirectory: directory });
	const id = (member: typeof one) => member.memberId;
	const describe = async (member: typeof one) => {
		const memberId = id(member);
		const tool = runtime.tools.definitions(memberId).find(tool => tool.name === 'shell')!;
		const more = await runtime.tools.run(runtime.tools.get('more_tools')!, { memberId, signal: new AbortController().signal, workingDirectory: directory }, {
			action: 'describe', tool_name: 'shell',
		});
		const declaration = scriptDeclarations(runtime.tools.available(memberId)).find(([name]) => name === 'shell')![1];
		assert.match(declaration, /outside_sandbox\?: boolean/);
		assert.match(more.output, /"outside_sandbox": \{\n\s+"type": "boolean"/);
		return { tool, more, declaration };
	};
	const first = await describe(one);
	t.mock.method(runtime.sandbox, 'effectivePlacement', () => ({ sandboxed: true }));
	assert.deepEqual(await describe(two), first);
	assert.deepEqual(await describe(one), first);
});

for (const cost of [20_000, 20_001]) {
	test(`整理后的工具更新按实际 Tools 成本判断 ${cost}`, async t => {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		const member = addAi(runtime, '明月', { tools: [] });
		const snapshots = snapshotsOf(runtime);
		const first = snapshots.prepare(member);
		runtime.memberFolders.update(member.memberId, { definition: { tools: ['browser'] } });
		const fixed = estimateTokens(first.tools) + estimateTokens(first.prefix);
		const next = snapshots.prepare(runtime.members.requireAi(member.memberId), { reusableTokens: cost - fixed });
		assert.equal(next.tools.some(tool => tool.name === 'browser'), cost === 20_000);
		assert.equal(notices(runtime, member.memberId).length, cost === 20_000 ? 0 : 1);
	});
}

test('沙箱状态只追加说明，B 按实际成本在 20000 和 20001 之间选择刷新', async t => {
	for (const cost of [20_000, 20_001]) {
		const runtime = testRuntime(t);
		t.after(() => runtime.close());
		const member = addAi(runtime, '明月', { tools: ['shell'] });
		const snapshots = snapshotsOf(runtime);
		const first = snapshots.prepare(member);
		t.mock.method(runtime.sandbox, 'effectivePlacement', () => ({ sandboxed: true }));
		const ordinary = snapshots.prepare(member);
		assert.deepEqual(ordinary.prefix, first.prefix);
		const original = runtime.timeline.all(member.memberId).at(-1)!;
		assert.ok(original.kind === 'change_notice' && original.notice.text.includes(SHELL_SANDBOX_RULES));
		runtime.timeline.setContextState(member.memberId, [original.itemId], 'pruned', null);
		const next = snapshots.prepare(member, { reusableTokens: cost - estimateTokens([first.prefix[1]]) });
		assert.deepEqual(next.tools, first.tools);
		assert.deepEqual(next.prefix[0], first.prefix[0]);
		if (cost === 20_000) {
			assert.ok(openingOf(next.prefix).includes(SHELL_SANDBOX_RULES));
			assert.equal(notices(runtime, member.memberId).length, 1);
		} else {
			assert.deepEqual(next.prefix, first.prefix);
			assert.deepEqual(notices(runtime, member.memberId)[1], { ...original.notice, wakes: false });
		}
	}
});

test('沙箱限制文案变化只刷新原本含限制的 B，并替换旧说明', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	let sandboxed = false;
	t.mock.method(runtime.sandbox, 'effectivePlacement', () => ({ sandboxed }));
	const { memberId } = addAi(runtime, '明月', { tools: ['shell'] });
	const member = () => runtime.members.requireAi(memberId);
	const snapshots = snapshotsOf(runtime);
	const read = () => JSON.parse(runtime.db.get<{ payload: string }>('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId)!.payload);
	const save = (value: unknown) => runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', JSON.stringify(value), memberId);
	const first = snapshots.prepare(member());
	sandboxed = true;
	snapshots.prepare(member());
	const original = notices(runtime, memberId)[0]!;
	const old = read();
	const { part, itemId } = old.active.find(([key]: [string]) => key === 'sandbox')[1];
	part.text = 'Old shell sandbox restriction.';
	runtime.db.run('UPDATE timeline_items SET payload_json = ? WHERE item_id = ?', JSON.stringify({ ...original, text: part.text, parts: [part] }), itemId);
	save(old);
	assert.deepEqual(snapshots.prepare(member()).prefix, first.prefix);
	assert.match(notices(runtime, memberId)[1]!.text, /Shell sandbox: Enabled/);
	const included = snapshots.prepare(member(), { reusableTokens: 0 });
	assert.ok(openingOf(included.prefix).includes(SHELL_SANDBOX_RULES));
	const outdated = read();
	outdated.opening.b = outdated.opening.b.replace(SHELL_SANDBOX_RULES, 'Old shell sandbox restriction.');
	save(outdated);
	const refreshed = snapshots.prepare(member());
	assert.deepEqual(refreshed.tools, first.tools);
	assert.deepEqual(refreshed.prefix, included.prefix);
});

test('仅改变工具注册顺序时保持快照和工具数组原样', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const member = addAi(runtime, '明月');
	const snapshots = snapshotsOf(runtime);
	const first = snapshots.prepare(member);
	const row = () => runtime.db.get('SELECT payload, updated_at FROM context_snapshots WHERE member_id = ?', member.memberId);
	const saved = row();
	const available = runtime.tools.available.bind(runtime.tools);
	t.mock.method(runtime.tools, 'available', (id: string) => available(id).reverse());
	const next = snapshots.prepare(member);
	assert.deepEqual(next.tools, first.tools);
	assert.deepEqual(next.prefix, first.prefix);
	assert.deepEqual(row(), saved);
	assert.deepEqual(notices(runtime, member.memberId), []);
});

test('B 更新保留 A 和工具，整理后按原文放回仍需要的说明', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '明月', { tools: [] });
	const snapshots = snapshotsOf(runtime);
	const member = () => runtime.members.requireAi(memberId);
	const first = snapshots.prepare(member());
	runtime.memberFolders.update(memberId, { definition: { tools: ['shell'], timeAwareness: false } });
	const preview = snapshots.current(member());
	assert.deepEqual(preview.prefix, first.prefix);
	assert.deepEqual(preview.tools, first.tools);
	assert.match(preview.notices[0]!.text, /New tools:[\s\S]*shell/);
	assert.equal(runtime.timeline.all(memberId).length, 0);
	snapshots.prepare(member());
	const update = runtime.timeline.all(memberId).find(item => item.kind === 'change_notice')!;
	assert.equal(update.kind, 'change_notice');
	const timeline = runtime.timeline;
	const original = update.kind === 'change_notice' ? update.notice : undefined;
	timeline.setContextState(memberId, [update.itemId], 'pruned', null);
	snapshots.prepare(member(), { reusableTokens: 30_000 });
	const restored = timeline.all(memberId).at(-1)!;
	assert.equal(restored.kind, 'change_notice');
	assert.equal(restored.wakes, false);
	assert.notEqual(restored.itemId, update.itemId);
	assert.equal(restored.contentNumber, update.contentNumber + 1);
	assert.deepEqual(restored.kind === 'change_notice' ? restored.notice : undefined, original);

	runtime.memberFolders.update(memberId, { prompt: '  长期职责  ' });
	const second = snapshots.prepare(member());
	assert.deepEqual(second.tools, first.tools);
	assert.deepEqual(second.prefix[0], first.prefix[0]);
	assert.match(openingOf(second.prefix), /runtime rules take precedence/);
	assert.match(openingOf(second.prefix), /Shell sandbox: Disabled/);
	assert.match(openingOf(second.prefix), /长期职责/);
	timeline.setContextState(memberId, timeline.all(memberId).filter(item => item.kind === 'change_notice').map(item => item.itemId), 'pruned', null);
	snapshots.prepare(member(), { reusableTokens: 30_000 });
	const latest = timeline.all(memberId).at(-1);
	assert.ok(latest?.kind === 'change_notice' && latest.notice.text.includes('New tools:'));
	assert.doesNotMatch(latest.notice.text, /Shell sandbox/);
});

test('工具更正在旧说明仍可见时原样放回，旧说明离开后不再放回', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '明月', { tools: ['browser'] });
	const snapshots = snapshotsOf(runtime);
	const prepare = () => snapshots.prepare(runtime.members.requireAi(memberId), { reusableTokens: 30_000 });
	prepare();
	runtime.memberFolders.update(memberId, { definition: { tools: [] } });
	prepare();
	const disabled = runtime.timeline.latestItemId(memberId);
	runtime.memberFolders.update(memberId, { definition: { tools: ['browser'] } });
	prepare();
	const correction = notices(runtime, memberId)[1]!;
	assert.match(correction.text, /tool browser, the opening of the context is current/);
	for (let round = 0; round < 2; round++) {
		runtime.timeline.setContextState(memberId, [runtime.timeline.latestItemId(memberId)], 'pruned', null);
		prepare();
		assert.deepEqual(notices(runtime, memberId)[2 + round], correction);
	}
	runtime.timeline.setContextState(memberId, [disabled, runtime.timeline.latestItemId(memberId)], 'pruned', null);
	prepare();
	assert.equal(notices(runtime, memberId).length, 4);
});

test('成员快照损坏或缺行只在正式准备时修复，其他成员保持原值', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const first = addAi(runtime, '明月');
	const second = addAi(runtime, '浮云');
	const snapshots = snapshotsOf(runtime);
	const read = (id: string) => runtime.db.get<{ payload: string; format_version: number }>('SELECT payload, format_version FROM context_snapshots WHERE member_id = ?', id);
	snapshots.prepare(first);
	snapshots.prepare(second);
	const secondSaved = read(second.memberId);
	const bad = ["UPDATE context_snapshots SET payload = '{' WHERE member_id = ?", "UPDATE context_snapshots SET payload = '{}' WHERE member_id = ?",
		'UPDATE context_snapshots SET format_version = 0 WHERE member_id = ?', 'DELETE FROM memory_snapshots WHERE member_id = ?'];
	for (const sql of bad) {
		runtime.db.run(sql, first.memberId);
		const before = read(first.memberId);
		const prefix = snapshots.current(first).prefix;
		assert.deepEqual(read(first.memberId), before);
		assert.deepEqual(snapshots.prepare(first).prefix, prefix);
		assert.equal(read(first.memberId)?.format_version, 1);
		assert.ok(runtime.memories.stored(first.memberId));
		assert.deepEqual(read(second.memberId), secondSaved);
	}
	runtime.memberFolders.update(first.memberId, { definition: { tools: [] } });
	snapshots.prepare(runtime.members.requireAi(first.memberId));
	const saved = JSON.parse(read(first.memberId)!.payload);
	assert.ok(saved.active.length > 0);
	const otherItem = runtime.timeline.appendChangeNotice(second.memberId, { text: '其他成员正文', brief: '其他成员' });
	saved.active[0][1].itemId = otherItem;
	const corrupt = JSON.stringify(saved);
	runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', corrupt, first.memberId);
	const current = runtime.members.requireAi(first.memberId);
	assert.deepEqual(snapshots.current(current).tools, runtime.tools.definitions(first.memberId));
	assert.equal(read(first.memberId)?.payload, corrupt);
	snapshots.prepare(current);
	assert.notEqual(read(first.memberId)?.payload, corrupt);
	assert.deepEqual(read(second.memberId), secondSaved);
});

test('整理区分记忆尚未通知、清空和非空全文', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const member = addAi(runtime, '明月');
	const id = member.memberId;
	const snapshots = snapshotsOf(runtime);
	runtime.memories.write(id, '开头的记忆', true);
	snapshots.prepare(member);
	assert.equal(runtime.memories.stored(id)?.notified, null);
	runtime.memories.write(id, '', false);
	snapshots.prepare(member, { reusableTokens: 30_000 });
	assert.equal(runtime.memories.stored(id)?.notified, '');
	assert.match(notices(runtime, id).at(-1)!.text, /long-term memory is now empty/);
	runtime.memories.write(id, '新全文', false);
	snapshots.prepare(member);
	const unchanged = runtime.db.get('SELECT payload, updated_at FROM context_snapshots WHERE member_id = ?', id);
	for (let i = 0; i < 3; i++) snapshots.prepare(member);
	assert.deepEqual(runtime.db.get('SELECT payload, updated_at FROM context_snapshots WHERE member_id = ?', id), unchanged);
	snapshots.prepare(member, { reusableTokens: 30_000 });
	assert.equal(runtime.memories.stored(id)?.notified, '新全文');
	assert.match(notices(runtime, id).at(-1)!.text, /latest full memory[\s\S]*新全文/);
	const current = snapshots.prepare(member, { reusableTokens: 0 });
	assert.match(openingOf(current.prefix), /新全文/);
	assert.equal(runtime.memories.stored(id)?.notified, null);
});

test('失败重试沿用已提交说明，成功前不推进已读位置', async t => {
	const model = new FakeModel();
	let runtime: Runtime;
	t.after(() => runtime.close());
	const directory = temporaryDirectory(t);
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), {
		...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testModels(), modelClient: model,
	});
	runtime = open();
	const { memberId } = addAi(runtime, '明月', { tools: [] });
	runtime.runs.start();
	runtime.timeline.appendUserInput(memberId, { text: '第一条' });
	await runtime.runs.idle();
	runtime.memberFolders.update(memberId, { definition: { tools: ['shell'] } });
	const before = runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)!.seen_through_item_id;
	model.script = () => { throw new ModelError('server', 'fake upstream failure', false); };
	runtime.timeline.appendUserInput(memberId, { text: '第二条' });
	await runtime.runs.idle();
	assert.equal(notices(runtime, memberId).length, 1);
	assert.equal(runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)?.seen_through_item_id, before);
	await runtime.close();
	runtime = open();
	assert.equal(runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)?.seen_through_item_id, before);
	model.script = () => [say('已重试')];
	runtime.runs.start();
	await runtime.runs.idle();
	assert.equal(model.requests.length, 2);
	runtime.runs.retry(memberId);
	await runtime.runs.idle();
	assert.equal(notices(runtime, memberId).length, 1);
	assert.deepEqual(model.requests[2]?.input, model.requests[1]?.input);
	assert.deepEqual(model.requests[2]?.tools, model.requests[1]?.tools);
	assert.ok(runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)!.seen_through_item_id > before);
});

test('调用后进程被强制结束，主动重试沿用说明并区分新旧终端', async t => {
	const directory = temporaryDirectory(t);
	const path = join(directory, 'runtime.sqlite');
	const oldTerminal = 'T_7KQ2M';
	const newTerminal = 'T_4HNF8';
	const script = `
		import { Runtime } from ${JSON.stringify(new URL('../runtime.ts', import.meta.url).href)};
		import { runtimeDirectories } from ${JSON.stringify(new URL('../dataDirectory.ts', import.meta.url).href)};
		import { testModels } from ${JSON.stringify(new URL('../testing.ts', import.meta.url).href)};
		const [path, directory, terminal] = process.argv.slice(1);
		const modelClient = { async respond(request) {
			process.send({ memberId, input: request.input, tools: request.tools });
			return new Promise(() => {});
		} };
		const runtime = new Runtime(path, { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testModels(), modelClient });
		const { memberId } = runtime.memberFolders.create('明月', { definition: { tools: [] } });
		await runtime.runs.contextPreview(memberId);
		runtime.runs.snapshots.prepare(runtime.members.requireAi(memberId));
		runtime.memberFolders.update(memberId, { definition: { tools: ['shell'] } });
		runtime.db.run("INSERT INTO terminal_states VALUES (?, ?, 'running')", terminal, memberId);
		runtime.runs.start();
		runtime.timeline.appendUserInput(memberId, { text: '等待回复' });
		setInterval(() => {}, 1000);
	`;
	const child = spawn(process.execPath, ['--input-type=module', '-e', script, path, directory, oldTerminal], {
		stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
	});
	const exited = once(child, 'exit');
	let sent: Pick<IModelRequest, 'tools' | 'input'> & { memberId: string };
	try {
		[sent] = await Promise.race([
			once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
			exited.then(([code, signal]) => { throw new Error(`测试进程提前退出：${code ?? signal}`); }),
		]) as [typeof sent];
	} finally {
		child.kill('SIGKILL');
		await exited;
	}
	const model = new FakeModel();
	const runtime = new Runtime(path, { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testModels(), modelClient: model });
	try {
		const { memberId } = sent;
		const seen = () => runtime.db.get<{ seen_through_item_id: number }>('SELECT seen_through_item_id FROM member_states WHERE member_id = ?', memberId)?.seen_through_item_id;
		assert.equal(seen(), 0);
		assert.deepEqual(runtime.terminals.states(memberId).map(row => ({ ...row })), [{ terminal_id: oldTerminal, state: 'restarted' }]);
		t.mock.method(runtime.terminals, 'list', () => [{ terminalId: newTerminal, createdBy: memberId, status: 'running', title: '测试终端' }]);
		runtime.runs.start();
		await runtime.runs.idle();
		assert.equal(model.requests.length, 0);
		assert.match(runtime.runs.stopReason(memberId)?.error ?? '', /未确认上游结果/);
		runtime.runs.retry(memberId);
		await runtime.runs.idle();
		assert.deepEqual(model.requests[0]?.tools, sent.tools);
		assert.deepEqual(model.requests[0]?.input.slice(0, sent.input.length), sent.input);
		assert.equal(notices(runtime, memberId).length, 2);
		const terminalNotice = notices(runtime, memberId)[1]!.text;
		assert.match(terminalNotice, new RegExp(`previous terminal ${oldTerminal} is no longer available`));
		assert.match(terminalNotice, new RegExp(`Running: ${newTerminal}`));
		assert.deepEqual(runtime.terminals.states(memberId), []);
		assert.ok(seen()! > 0);
	} finally {
		await runtime.close();
	}
});

for (const [trigger, initialTime] of [['固定规则', true], ['工具定义', false], ['身份', true], ['整理', false]] as const) {
	test(`时间感知${initialTime ? '开→关' : '关→开'}重启后保持旧 A，经${trigger}重建时采用当前开关`, async t => {
		let runtime: Runtime;
		t.after(() => runtime.close());
		const directory = temporaryDirectory(t);
		const open = () => new Runtime(join(directory, 'runtime.sqlite'), { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null });
		runtime = open();
		const { memberId } = addAi(runtime, '明月', { timeAwareness: initialTime, tools: ['shell'] });
		const member = () => runtime.members.requireAi(memberId);
		const stored = () => JSON.parse(runtime.db.get<{ payload: string }>('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId)!.payload);
		const first = snapshotsOf(runtime).prepare(member());
		runtime.memberFolders.update(memberId, { definition: { timeAwareness: !initialTime, tools: ['shell'] } });
		assert.deepEqual(snapshotsOf(runtime).prepare(member()).prefix[0], first.prefix[0]);
		const notice = runtime.timeline.latestItemId(memberId);
		assert.match(notices(runtime, memberId)[0]!.text, initialTime ? /Time awareness disabled/ : /Time awareness enabled/);
		await runtime.close();
		runtime = open();
		const snapshots = snapshotsOf(runtime);
		assert.deepEqual(snapshots.prepare(member()).prefix, first.prefix);
		assert.equal(notices(runtime, memberId).length, 1);
		assert.equal(stored().observed.timeAware, !initialTime);
		runtime.memberFolders.update(memberId, { prompt: '只刷新 B' });
		assert.deepEqual(snapshots.prepare(member()).prefix[0], first.prefix[0]);
		const prior = stored();
		if (trigger === '固定规则') prior.opening.baseRules += '\nOld rule.';
		if (trigger === '工具定义') prior.opening.tools.find((tool: { name: string }) => tool.name === 'shell').description += '\nOld tool description.';
		if (trigger === '身份') prior.opening.name = '旧名字';
		runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', JSON.stringify(prior), memberId);
		runtime.timeline.setContextState(memberId, [notice], 'pruned', null);
		const next = snapshots.prepare(member(), trigger === '整理' ? { reusableTokens: 0 } : undefined);
		const text = JSON.stringify(next.prefix[0]);
		if (initialTime) assert.doesNotMatch(text, /# Time/);
		else assert.match(text, /# Time/);
		assert.notDeepEqual(next.prefix[0], first.prefix[0]);
		assert.equal(stored().opening.state.timeAware, !initialTime);
		assert.equal(notices(runtime, memberId).length, 1);
		assert.deepEqual(snapshots.prepare(member()).prefix, next.prefix);
	});
}

for (const hadShell of [false, true]) {
	test(`模拟沙箱重启后按旧 B 的 hasShell=${hadShell} 比较原文`, async t => {
		let runtime: Runtime;
		t.after(() => runtime.close());
		const directory = temporaryDirectory(t);
		const open = () => {
			const instance = new Runtime(join(directory, 'runtime.sqlite'), { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null });
			t.mock.method(instance.sandbox, 'effectivePlacement', () => ({ sandboxed: true }));
			return instance;
		};
		runtime = open();
		const { memberId } = addAi(runtime, '明月', { tools: hadShell ? ['shell'] : [] });
		const member = () => runtime.members.requireAi(memberId);
		const first = snapshotsOf(runtime).prepare(member());
		const saved = JSON.parse(runtime.db.get<{ payload: string }>('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId)!.payload);
		assert.equal(saved.opening.state.environment.hasShell, hadShell);
		if (hadShell) {
			saved.opening.b = saved.opening.b.replace(SHELL_SANDBOX_RULES, 'Old shell sandbox restriction.');
			runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', JSON.stringify(saved), memberId);
		}
		runtime.memberFolders.update(memberId, { definition: { tools: hadShell ? [] : ['shell'] } });
		await runtime.close();
		runtime = open();
		const snapshots = snapshotsOf(runtime);
		const next = snapshots.prepare(member());
		assert.deepEqual(next.tools, first.tools);
		assert.deepEqual(next.prefix[0], first.prefix[0]);
		if (hadShell) {
			assert.notDeepEqual(next.prefix[1], first.prefix[1]);
			assert.doesNotMatch(openingOf(next.prefix), /Shell sandbox|Old shell sandbox restriction/);
		} else {
			assert.deepEqual(next.prefix[1], first.prefix[1]);
			const original = notices(runtime, memberId)[0]!;
			assert.match(original.text, /New tools:[\s\S]*shell/);
			assert.ok(original.text.includes(SHELL_SANDBOX_RULES));
			runtime.memberFolders.update(memberId, { prompt: '只刷新 B' });
			const profile = snapshots.prepare(member());
			assert.deepEqual(profile.tools, first.tools);
			assert.deepEqual(profile.prefix[0], first.prefix[0]);
			assert.ok(openingOf(profile.prefix).includes(SHELL_SANDBOX_RULES));
			const toolNotice = runtime.timeline.all(memberId).find(item => item.kind === 'change_notice' && item.notice.text === original.text)!;
			runtime.timeline.setContextState(memberId, [toolNotice.itemId], 'pruned', null);
			snapshots.prepare(member(), { reusableTokens: 30_000 });
			assert.match(notices(runtime, memberId).at(-1)!.text, /New tools:[\s\S]*shell/);
			assert.ok(!notices(runtime, memberId).at(-1)!.text.includes(SHELL_SANDBOX_RULES));
		}
	});
}

test('时间规则的原文仅在旧 A 含时间段时参与比较', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '明月', { timeAwareness: false });
	const snapshots = snapshotsOf(runtime);
	const member = () => runtime.members.requireAi(memberId);
	const first = snapshots.prepare(member());
	runtime.memberFolders.update(memberId, { definition: { timeAwareness: true } });
	assert.deepEqual(snapshots.prepare(member()).prefix, first.prefix);
	const enabled = snapshots.prepare(member(), { reusableTokens: 0 });
	assert.match(JSON.stringify(enabled.prefix[0]), /# Time/);
	const saved = JSON.parse(runtime.db.get<{ payload: string }>('SELECT payload FROM context_snapshots WHERE member_id = ?', memberId)!.payload);
	const obsolete = saved.opening.timeRules;
	saved.opening.timeRules = `${obsolete} Previous time guidance.`;
	saved.opening.a = saved.opening.a.replace(obsolete, saved.opening.timeRules);
	runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', JSON.stringify(saved), memberId);
	runtime.memberFolders.update(memberId, { definition: { timeAwareness: false } });
	const restored = snapshots.prepare(member());
	assert.deepEqual(restored.tools, first.tools);
	assert.deepEqual(restored.prefix[0], first.prefix[0]);
});

test('固定内容逐字比较，从 Tools、A 或 B 开始只向后刷新', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const member = addAi(runtime, '明月', { tools: ['shell'], timeAwareness: false });
	const snapshots = snapshotsOf(runtime);
	const editor = () => runtime.members.requireAi(member.memberId);
	const snapshot = () => JSON.parse(runtime.db.get<{ payload: string }>('SELECT payload FROM context_snapshots WHERE member_id = ?', member.memberId)!.payload);
	const replace = (value: unknown) => runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', JSON.stringify(value), member.memberId);
	const first = snapshots.prepare(member);
	runtime.memberFolders.update(member.memberId, { definition: { tools: ['shell', 'browser'], timeAwareness: true } });
	const b = snapshot();
	b.opening.b = b.opening.b.replace('# Contacts', '# Old address book');
	replace(b);
	const contact = runtime.members.createHuman('张三');
	const nextB = snapshots.prepare(editor());
	assert.deepEqual(nextB.tools, first.tools);
	assert.deepEqual(nextB.prefix[0], first.prefix[0]);
	assert.match(openingOf(nextB.prefix), new RegExp(`# Contacts[\\s\\S]*张三 \\(${contact.memberId}, human\\)`));
	assert.ok(notices(runtime, member.memberId).every(notice => !notice.text.includes(contact.memberId)));
	const a = snapshot();
	a.opening.baseRules += ' old rules';
	replace(a);
	const nextA = snapshots.prepare(editor());
	assert.deepEqual(nextA.tools, first.tools);
	assert.match(JSON.stringify(nextA.prefix[0]), /# Time/);
	const tools = snapshot();
	tools.opening.tools.find((tool: { name: string }) => tool.name === 'shell').description += ' old tool description';
	replace(tools);
	assert.ok(snapshots.prepare(editor()).tools.some(tool => tool.name === 'browser'));
});

test('终端控制权事件保留正文和唤醒，但不覆盖生命周期或制造失效说明', async t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const ai = addAi(runtime, '明月');
	const id = ai.memberId;
	const { timeline, db } = runtime;
	const [closed, exited, controlOnly] = ['T_7KQ2M', 'T_8KQ2M', 'T_9KQ2M'] as const;
	const snapshots = snapshotsOf(runtime);
	snapshots.prepare(ai);
	const run = db.get<{ run_id: number }>("INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'completed', 1) RETURNING run_id", id)!;
	const request = db.get<{ request_id: number }>(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at)
		VALUES (?, 'response', 'test', 'fake', 0, 'completed', 1) RETURNING request_id`, run.run_id)!;
	timeline.appendToolResult(id, request.request_id, { callId: 'terminal', name: 'terminal', output: '已创建', isError: false,
		terminals: [{ terminalId: closed, state: 'running' }] });
	const toolResult = timeline.latestItemId(id);
	timeline.appendTaskResult(id, { taskId: 'B_TEST', toolName: 'terminal', status: 'completed', output: '已创建',
		terminals: [{ terminalId: exited, state: 'running' }] }, false);
	const taskResult = timeline.latestItemId(id);
	timeline.appendTerminalEvent(id, { terminalId: closed, event: 'closed', closedBy: 'user', request: null, waiting: false });
	const closedEvent = timeline.latestItemId(id);
	timeline.appendTerminalEvent(id, { terminalId: closed, event: 'released', request: null, waiting: true });
	timeline.appendTerminalEvent(id, { terminalId: exited, event: 'exited', exitCode: 0, request: null, waiting: false });
	const exitedEvent = timeline.latestItemId(id);
	timeline.appendTerminalEvent(id, { terminalId: exited, event: 'declined', request: '请查看', waiting: true });
	timeline.appendTerminalEvent(id, { terminalId: controlOnly, event: 'released', request: null, waiting: false });
	timeline.appendTerminalEvent(id, { terminalId: controlOnly, event: 'declined', request: '请查看', waiting: true });
	const observe = (terminalId: string, state?: 'running' | 'closed' | 'exited') => {
		const result = timeline.terminalObservation(id, terminalId, state);
		return result && { ...result };
	};
	assert.deepEqual(observe(closed), { itemId: closedEvent, state: 'closed' });
	assert.deepEqual(observe(exited), { itemId: exitedEvent, state: 'exited' });
	assert.deepEqual(observe(closed, 'running'), { itemId: toolResult, state: 'running' });
	assert.deepEqual(observe(exited, 'running'), { itemId: taskResult, state: 'running' });
	assert.deepEqual(observe(closed, 'closed'), { itemId: closedEvent, state: 'closed' });
	assert.deepEqual(observe(exited, 'exited'), { itemId: exitedEvent, state: 'exited' });
	assert.equal(observe(closed, 'exited'), undefined);
	assert.equal(observe(exited, 'closed'), undefined);
	assert.equal(observe(controlOnly), undefined);
	assert.equal(observe(controlOnly, 'running'), undefined);
	assert.deepEqual(timeline.all(id).flatMap(item => item.kind === 'terminal_event' ? [[item.event.event, item.wakes]] : []), [
		['closed', false], ['released', true], ['exited', false], ['declined', true], ['released', false], ['declined', true],
	]);
	db.run("INSERT INTO terminal_states VALUES (?, ?, 'closed'), (?, ?, 'closed')", closed, id, controlOnly, id);
	for (let i = 0; i < 2; i++) snapshots.prepare(ai);
	assert.deepEqual(notices(runtime, id), []);
	assert.deepEqual(runtime.terminals.states(id), []);
	const preview = await runtime.runs.contextPreview(id);
	assert.equal(preview.items.filter(item => item.kind === 'terminal_event').length, 6);
});

test('终端失效记录重启只消费一次，预览和回滚不消费，彻底删除后无残留', async t => {
	const directory = temporaryDirectory(t);
	const path = join(directory, 'runtime.sqlite');
	const open = () => new Runtime(path, { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null });
	let runtime = open();
	const member = addAi(runtime, '明月');
	const id = member.memberId;
	const prefix = snapshotsOf(runtime).prepare(member).prefix;
	runtime.db.run("INSERT INTO terminal_states VALUES ('T_7KQ2M', ?, 'running')", id);
	await runtime.close();
	for (let round = 0; round < 2; round++) {
		runtime = open();
		assert.deepEqual(runtime.terminals.states(id).map(row => ({ ...row })), [{ terminal_id: 'T_7KQ2M', state: 'restarted' }]);
		const snapshots = snapshotsOf(runtime);
		const current = runtime.members.requireAi(id);
		assert.deepEqual(snapshots.current(current).prefix, prefix);
		assert.match(snapshots.current(current).notices[0]!.text, /T_7KQ2M/);
		assert.throws(() => runtime.db.transaction(() => {
			snapshots.prepare(current);
			throw new Error('rollback');
		}), /rollback/);
		assert.equal(notices(runtime, id).length, 0);
		assert.equal(runtime.terminals.states(id).length, 1);
		if (round === 0) await runtime.close();
	}
	snapshotsOf(runtime).prepare(runtime.members.requireAi(id));
	assert.equal(notices(runtime, id).length, 1);
	assert.deepEqual(runtime.terminals.states(id), []);
	await runtime.close();
	runtime = open();
	snapshotsOf(runtime).prepare(runtime.members.requireAi(id));
	assert.equal(notices(runtime, id).length, 1);
	runtime.memberFolders.remove(id);
	runtime.restoreMember(id);
	assert.ok(runtime.memories.stored(id));
	runtime.memberFolders.remove(id);
	await runtime.purgeMember(id);
	assert.equal(runtime.memories.stored(id), undefined);
	assert.equal(runtime.db.get('SELECT 1 FROM context_snapshots WHERE member_id = ?', id), undefined);
	assert.deepEqual(runtime.terminals.states(id), []);
	await runtime.close();
});

for (const consumed of [false, true]) {
	test(`重启后已退出终端的画面失效，原始退出信息消失后停止恢复说明（已消费 ${consumed}）`, async t => {
		let runtime: Runtime;
		t.after(() => runtime.close());
		const directory = temporaryDirectory(t);
		const open = () => new Runtime(join(directory, 'runtime.sqlite'), { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null });
		runtime = open();
		const member = addAi(runtime, '明月');
		const id = member.memberId;
		const terminalId = 'T_7KQ2M';
		snapshotsOf(runtime).prepare(member);
		runtime.timeline.appendTerminalEvent(id, { terminalId, event: 'exited', request: null, waiting: false, exitCode: 0 });
		const observation = runtime.timeline.latestItemId(id);
		if (consumed) {
			const row = runtime.db.get<{ payload: string }>('SELECT payload FROM context_snapshots WHERE member_id = ?', id)!;
			const snapshot = JSON.parse(row.payload);
			snapshot.terminals = [[terminalId, { title: '测试', state: 'exited', itemId: observation, exitedItemId: observation }]];
			runtime.db.run('UPDATE context_snapshots SET payload = ? WHERE member_id = ?', JSON.stringify(snapshot), id);
		} else runtime.db.run("INSERT INTO terminal_states VALUES (?, ?, 'exited')", terminalId, id);
		await runtime.close();
		runtime = open();
		const current = runtime.members.requireAi(id);
		const snapshots = snapshotsOf(runtime);
		snapshots.prepare(current);
		const invalidation = runtime.timeline.latestItemId(id);
		const notice = notices(runtime, id)[0]!;
		assert.match(notice.text, /runtime restarted.*T_7KQ2M.*no longer available/);
		assert.equal(notice.wakes, false);
		assert.deepEqual(runtime.terminals.states(id), []);
		runtime.timeline.setContextState(id, [invalidation], 'pruned', null);
		snapshots.prepare(current, { reusableTokens: 30_000 });
		assert.deepEqual(notices(runtime, id)[1], notice);
		runtime.timeline.setContextState(id, [observation, runtime.timeline.latestItemId(id)], 'pruned', null);
		snapshots.prepare(current, { reusableTokens: 30_000 });
		assert.equal(notices(runtime, id).length, 2);
	});
}
