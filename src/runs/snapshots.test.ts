import { autonomyOn, autonomyOff } from './rules.ts';
import { SANDBOX_RULES } from '../tools/command/shell.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import type { IModelClient, IModelRequest, IModelResponse } from '../models/client.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { addAi, openingOf, temporaryDirectory, testModels, testRuntime, timelineOf, withoutNumbers } from '../testing.ts';
import type { IModelOutputItem } from '../timeline/timeline.ts';
import { toolSummary } from '../tools/tools.ts';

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
	const labels = new Map([[human.memberId, `张三 (${human.memberId}, human)`], [host.memberId, `沈安 (${host.memberId}, AI) [you]`]]);
	const text = [
		'Runtime update', '', '## Tools and skills',
		'Tools no longer available:', '- browser', '',
		'New skills:',
		'- drafts: 写草稿的方法',
		'', '## Contacts',
		`New group chat "项目组" (${group.groupId})`,
		`- Creator: 张三 (${human.memberId}, human)`,
		'- Following: No',
		`- Members: ${group.members.map(membership => labels.get(membership.memberId)).join(', ')}`, '',
		`- Can now message directly: 李四 (${other.memberId}, human)`,
	].join('\n');
	assert.equal(lastText(second!), text);
	assert.deepEqual(notices(runtime, host.memberId), [{ text, brief: '工具 browser 不再可用；新增技能 drafts；加入群聊「项目组」；新增可私聊成员 李四', wakes: false }]);

	// 和上一次请求比：browser 去掉后又能用了算新增，技能去掉又加回来不算。
	configure(['notes'], ['browser']);
	configure(['notes', 'drafts'], []);
	await send('再问一次');
	const browser = runtime.tools.get('browser')!;
	assert.equal(lastText(model.requests.at(-1)!), `Runtime update | Tools and skills\nNew progressive tools:\n- browser: ${toolSummary(browser)}`);
	assert.deepEqual(model.requests.at(-1)!.tools, first!.tools);

	await send('最后一次');
	assert.equal(notices(runtime, host.memberId).length, 2);
	await runtime.close();
});

test('运行时变动：五类变化合为一条，保留权限、沙箱规则和开头快照', async t => {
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
	t.mock.method(runtime.sandbox, 'state', () => ({ kind: enabled ? 'ready' : 'off' }));
	t.mock.method(runtime.shells, 'current', () => enabled ? { kind: 'pwsh', label: 'PowerShell' } : { kind: 'bash', label: 'Bash' });
	runs.start();
	await send();
	const first = model.requests[0]!;
	assert.match(JSON.stringify(first.input[0]), /require no reply and assign no new task/);
	const directory = temporaryDirectory(t);
	runtime.skills.create('drafts', 'Write drafts', '# Drafts');
	enabled = true;
	runtime.memberFolders.update(memberId, { definition: {
		tools: ['shell'], skills: ['drafts'], workingDirectory: directory, timeAwareness: false, autonomy: true,
	} });
	const { memberId: human } = runtime.members.createHuman('张三');
	const { groupId } = runtime.groups.create(memberId, '讨论', [human]);
	runtime.groups.setWatching(groupId, memberId, true, 'self');
	await send();
	const updates = notices(runtime, memberId);
	assert.equal(updates.length, 1);
	assert.equal(updates[0]!.wakes, false);
	const text = updates[0]!.text;
	assert.deepEqual(text.split('\n').filter(line => line.startsWith('## ')), ['## Tools and skills', '## Environment', '## Time awareness', '## Autonomous collaboration', '## Contacts']);
	assert.ok(text.startsWith('Runtime update\n\n## '));
	assert.ok(text.includes('- drafts: Write drafts'));
	assert.ok(text.includes('- browser'));
	assert.ok(text.includes(SANDBOX_RULES));
	assert.ok(text.includes('PowerShell') && text.includes(directory));
	assert.ok(text.includes('Time awareness disabled. Existing timestamps show when earlier events occurred and do not indicate the current time.'));
	assert.ok(text.includes(autonomyOn(false, false)));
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
	const title = 'Runtime update | Contacts';
	const group = `Group chat "项目组" (${groupId})`;
	assert.deepEqual(notices(runtime, me).map(item => item.text), [
		[title, group,
			`- Members added: 陈屿 (${next}, AI)`,
			`- Members no longer in the group: 林岚 (${old}, AI)`, '',
			`- Can now message directly: 陈屿 (${next}, AI)`,
			`- Can no longer message directly: 林岚 (${old}, AI)`,
		].join('\n'),
		`${title}\nYou are no longer in group chat "项目组" (${groupId}).`,
	]);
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

test('换了模型或压缩之后重新生成快照，不追加说明', async t => {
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
		if (request.textFormat) return [say(JSON.stringify({ ops: [{ op: 'prune', ids: [1] }], memory: [] }))];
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
	assert.ok(model.requests[2]!.textFormat);
	await send('压缩之后');
	assert.deepEqual(model.requests.at(-1)!.tools, runtime.tools.definitions(host.memberId));
	assert.ok(!names(model.requests.at(-1)!).includes('edit_file'));

	configure([], ['files', 'browser']);
	runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
	await send('换了模型');
	assert.equal(model.requests.at(-1)!.model, 'b');
	assert.deepEqual(model.requests.at(-1)!.tools, runtime.tools.definitions(host.memberId));
	assert.ok(!names(model.requests.at(-1)!).includes('browser'));
	assert.deepEqual(notices(runtime, host.memberId), []);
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

test('时间感知：关了之后收到的内容不带时间，下次请求前追加说明；运行规则跟着快照，换了模型或压缩之后才改；再开又带上', async t => {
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

	// 换了模型，快照重新生成，规则里不再说时间。
	runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
	now += 24 * 60 * 60_000;
	await send('三');
	assert.ok(!rules(model.requests[2]!).includes('# Time'));
	assert.deepEqual(received(model.requests[2]!).at(-1), ['三', undefined]);

	// 再打开：之后收到的又带时间，下次请求前说明；规则等下次重新生成快照才加回来。
	runtime.memberFolders.update(host.memberId, { definition: { model: { provider: 'test', name: 'b' } } });
	await send('四');
	const on = 'Runtime update | Time awareness\nTime awareness enabled. The runtime will periodically include the receipt time after the content number.';
	assert.equal(lastText(model.requests[3]!), on);
	assert.ok(!rules(model.requests[3]!).includes('# Time'));
	// 和上下文里还留着的时间比：最晚的完整时间是一天前的，这条带完整的。
	const [fourth, fourthTime] = received(model.requests[3]!).at(-1)!;
	assert.equal(fourth, '四');
	assert.match(fourthTime!, FULL_TIME);
	runtime.memberFolders.setModel(host.memberId, null, null);
	await send('五');
	assert.ok(rules(model.requests[4]!).includes(TIME_RULE));
	assert.deepEqual(notices(runtime, host.memberId), [
		{ text: off, brief: '关闭时间感知', wakes: false },
		{ text: on, brief: '开启时间感知', wakes: false },
	]);
	await runtime.close();
});

test('自主协作：开着时运行规则里有授权段；关掉后下次请求前追加说明、规则跟着快照走（换模型或压缩后）；再打开同理', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels([{ model: 'a' }, { model: 'b' }]), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { autonomy: true });
	// 给它 manage-members 技能和 manage_group 工具：授权提示词里不再补「没有技能/没有工具」的说明。
	const tools = [...runtime.tools.list(host.memberId).filter(entry => entry.configurable && entry.enabled).map(entry => entry.name), 'manage_group'];
	runtime.memberFolders.update(host.memberId, { definition: { autonomy: true, skills: ['manage-members'], tools } });
	const send = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	const rules = (request: IModelRequest) => String((request.input[0] as Record<string, any>)['content'][0].text);
	const rule = autonomyOn(true, true);
	const on = `Runtime update | Autonomous collaboration\n${rule}`;
	const off = `Runtime update | Autonomous collaboration\n${autonomyOff}`;
	model.script = () => [say('好')];
	runtime.runs.start();
	await send('一');
	assert.ok(rules(model.requests[0]!).includes(`# Autonomous collaboration\n${rule}`));

	// 关掉：规则不改，开头不变，缓存不断；下次请求前说明。
	runtime.memberFolders.update(host.memberId, { definition: { autonomy: false, skills: ['manage-members'], tools } });
	assert.equal(runtime.members.get(host.memberId)!.autonomy, false);
	await send('二');
	assert.equal(lastText(model.requests[1]!), off);
	assert.deepEqual(model.requests[1]!.input.slice(0, model.requests[0]!.input.length), model.requests[0]!.input);

	// 换模型，快照重新生成，规则里不再说自主协作。
	runtime.memberFolders.setModel(host.memberId, { provider: 'test', name: 'b' }, null);
	await send('三');
	assert.ok(!rules(model.requests[2]!).includes('# Autonomous collaboration'));

	// 再打开：下次请求前说明，规则等下次重新生成快照才加回来。
	runtime.memberFolders.update(host.memberId, { definition: { autonomy: true, model: { provider: 'test', name: 'b' }, skills: ['manage-members'], tools } });
	await send('四');
	assert.equal(lastText(model.requests[3]!), on);
	assert.ok(!rules(model.requests[3]!).includes('# Autonomous collaboration'));
	runtime.memberFolders.setModel(host.memberId, null, null);
	await send('五');
	assert.ok(rules(model.requests[4]!).includes(`# Autonomous collaboration\n${rule}`));
	assert.deepEqual(notices(runtime, host.memberId), [
		{ text: off, brief: '关闭自主协作', wakes: false },
		{ text: on, brief: '开启自主协作', wakes: false },
	]);
	await runtime.close();
});

test('自主协作：没有 manage-members 技能、没有 manage_group 工具时，授权提示词里各补一句', async t => {
	const model = new FakeModel();
	const runtime = testRuntime(t, { models: testModels(), modelClient: model });
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { autonomy: true });
	const send = async (text: string) => {
		runtime.messages.send(human.memberId, { kind: 'direct', memberId: host.memberId }, text);
		await runtime.runs.idle();
	};
	const rules = (request: IModelRequest) => String((request.input[0] as Record<string, any>)['content'][0].text);
	model.script = () => [say('好')];
	runtime.runs.start();
	await send('一');
	const text = rules(model.requests[0]!);
	assert.ok(text.includes('To create AI members, use the manage-members skill; to create and manage group chats, use the manage_group tool'));
	assert.ok(text.includes('You do not have the manage-members skill right now, so you cannot create AI members'));
	assert.ok(text.includes('You do not have the manage_group tool right now, so you cannot create group chats'));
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
	assert.match(openingOf(input), /^# Member profile\n[\s\S]*你负责订会议室。\n\n# Your memory\n[\s\S]*张三喜欢周五开会\n\n# Runtime environment\n- Operating system: [\s\S]*\n\n# Contacts\n/);
	assert.doesNotMatch(openingOf(input), /Time:/);
	// 编号是一条单独的消息，时间写在编号后面；正文是下一条。
	assert.match(input[2]!['content'][0].text, /^\[content \d+\] Time: \d{4}-\d{2}-\d{2} \d{2}:\d{2} [A-Z][a-z]{2} \([\w/]+, UTC[+-]\d{2}:\d{2}\)$/);
	assert.match(input[3]!['content'][0].text, /^[\s\S]*在吗$/);
	await runtime.close();
});

test('通讯录：每个群写群名和 ID、创建者、关注没有，下一行是成员，自己注明「你自己」；然后是能私聊的成员', async t => {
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
	const labels = new Map([[human.memberId, `张三 (${human.memberId}, human)`], [host.memberId, `沈安 (${host.memberId}, AI, you)`], [other.memberId, `北辰 (${other.memberId}, AI)`]]);
	const membersOf = (groupId: string) => runtime.groups.get(groupId)!.members.map(membership => labels.get(membership.memberId)).join(', ');
	const opening = openingOf(model.requests[0]!.input);
	assert.equal(opening.slice(opening.indexOf('# Contacts')), [
		'# Contacts',
		'Contacts only indicate that you have permission to contact these members or group chats; they are not a recipient list for replying to the current content. Do not treat a listed member as the default recipient of the current reply. For a group chat you follow, every new message wakes you; for a group chat you do not follow, only messages that mention you wake you, and other messages are provided the next time you are woken.',
		'',
		'## Group chats',
		`- "项目组" (${theirs.groupId}), creator: 张三 (${human.memberId}, human), not followed`,
		`  Members: ${membersOf(theirs.groupId)}`,
		`- "小组" (${own.groupId}), creator: 沈安 (${host.memberId}, AI, you), followed`,
		`  Members: ${membersOf(own.groupId)}`,
		'',
		'## Members you can message directly',
		`- 张三 (${human.memberId}, human)`,
		'',
		'The list above is the contact list, not a source line.',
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
