import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { IModelClient, IModelRequest } from '../../models/client.ts';
import { ModelConfig } from '../../models/config.ts';
import { runtimeDirectories } from '../../dataDirectory.ts';
import { Runtime } from '../../runtime.ts';
import { addAi, temporaryDirectory, testModels, testRuntime, testSubMemberModels } from '../../testing.ts';
import { SUB_MEMBERS } from './subMembers.ts';

const signal = new AbortController().signal;
const subMembersSummary = /\bCreate AI members\b.*\bruntime-assigned names and IDs\b.*\bmanage only\b.*\bcreated directly\b/i;

test('下属工具的六个动作遵守归属、配置范围、双向私聊及软删除', async t => {
	const runtime = testRuntime(t, { models: testSubMemberModels() });
	t.after(() => runtime.close());
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS, 'shell', 'manage_group', 'files'], skills: ['manage-members'] });
	const stranger = addAi(runtime, '浮云', { tools: [SUB_MEMBERS] });
	const disabled = addAi(runtime, '日光', { tools: [] });
	const tool = runtime.tools.get(SUB_MEMBERS)!;
	const call = (memberId: string, args: Record<string, unknown>) => runtime.tools.runWithValue(tool, { memberId, signal, workingDirectory: runtime.members.requireAi(memberId).defaultWorkingDirectory! }, args);
	assert.match((await call(disabled.memberId, { action: 'list' })).result.output, /not enabled/i);
	assert.equal(runtime.tools.list().find(item => item.name === SUB_MEMBERS)?.policy, 'ask');
	assert.equal(runtime.tools.list().find(item => item.name === SUB_MEMBERS)?.enabled, false);
	const catalog = (await call(parent.memberId, { action: 'catalog' })).value as { tools: { name: string; enabled_by_default: boolean }[] };
	assert.equal(catalog.tools.some(tool => tool.name === SUB_MEMBERS || tool.name === 'manage_group' || tool.name === 'search_history'), false);
	assert.equal(catalog.tools.find(tool => tool.name === 'browser')?.enabled_by_default, false);
	assert.equal(catalog.tools.find(tool => tool.name === 'shell')?.enabled_by_default, true);
	const named = await call(parent.memberId, { action: 'create', name: '人工取名' });
	assert.equal(named.result.isError, true);
	assert.match(named.result.output, /Unknown argument.*name/);
	assert.deepEqual((await call(parent.memberId, { action: 'list' })).value, []);
	assert.match((await call(parent.memberId, { action: 'create', tools: ['manage_group'] })).result.output, /Cannot assign/);
	assert.match((await call(parent.memberId, { action: 'create', tools: ['write_file'] })).result.output, /Cannot assign/);
	const root = runtime.members.requireAi(parent.memberId).defaultWorkingDirectory!;
	mkdirSync(join(root, 'web'), { recursive: true });
	const outside = temporaryDirectory(t);
	symlinkSync(outside, join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
	for (const subdirectory of [outside, '../', 'outside', 'missing']) {
		assert.match((await call(parent.memberId, { action: 'create', subdirectory })).result.output, /Cannot resolve/);
	}
	runtime.tools.setPolicy(parent.memberId, 'shell', 'ask');
	const created = await call(parent.memberId, { action: 'create', description: '网页审查', tools: ['shell', 'browser'], skills: [], subdirectory: 'web' });
	assert.equal(created.result.isError, false, created.result.output);
	const { member_id: id, name } = JSON.parse(created.result.output) as { member_id: string; name: string };
	assert.match(id, /^M_/);
	assert.ok(name);
	const child = runtime.members.requireAi(id);
	assert.equal(child.name, name);
	const fetched = await call(parent.memberId, { action: 'get', member_id: id });
	assert.equal(fetched.result.isError, false, fetched.result.output);
	const identity = fetched.value as { member_id: string; name: string };
	assert.equal(identity.member_id, id);
	assert.equal(identity.name, name);
	assert.equal(child.prompt, '');
	assert.equal(runtime.memories.read(id), '');
	assert.equal(child.workingDirectory?.endsWith(`${join(root, 'web').slice(-3)}`), true);
	assert.deepEqual(child.tools, ['shell', 'browser']);
	assert.deepEqual(child.skills, []);
	assert.equal(runtime.tools.list(id).find(tool => tool.name === 'shell')?.policy, 'ask');
	assert.equal(runtime.members.canDirectMessage(runtime.members.requireAi(parent.memberId), child), true);
	assert.match((await call(stranger.memberId, { action: 'get', member_id: id })).result.output, /No subordinate/);
	assert.match((await call(parent.memberId, { action: 'update', member_id: id })).result.output, /at least one/);
	runtime.memberFolders.update(id, { definition: { tools: ['shell', 'manage_group'] } });
	const updated = await call(parent.memberId, { action: 'update', member_id: id, tools: [], prompt: '长期职责' });
	assert.equal(updated.result.isError, false, updated.result.output);
	assert.deepEqual(runtime.members.requireAi(id).tools, ['manage_group']);
	const history = runtime.tools.list(id).find(tool => tool.name === 'search_history')!;
	assert.deepEqual([history.enabled, history.configurable, history.policies], [true, false, []]);
	assert.equal(runtime.members.requireAi(id).prompt, '长期职责');
	assert.equal(runtime.members.canDirectMessage(runtime.members.requireAi(parent.memberId), runtime.members.requireAi(id)), false);
	assert.equal((await call(parent.memberId, { action: 'delete', member_id: id })).result.isError, false);
	assert.equal(runtime.members.get(id)?.deleted, true);
	assert.equal(runtime.members.get(id)?.purged, false);
	assert.deepEqual((await call(parent.memberId, { action: 'list' })).value, [{ member_id: id, name: child.name, description: '', status: 'deleted' }]);
	assert.equal((await call(parent.memberId, { action: 'get', member_id: id })).result.isError, false);
	assert.ok(readFileSync(join(runtime.memberFolders.directory, parent.name, 'member.json'), 'utf8').includes(child.name));
	await runtime.purgeMember(id);
	assert.deepEqual((await call(parent.memberId, { action: 'list' })).value, []);
	const replacement = addAi(runtime, child.name);
	assert.match((await call(parent.memberId, { action: 'get', member_id: replacement.memberId })).result.output, /No subordinate/);
	assert.equal(runtime.db.get('SELECT 1 FROM pending_file_operations'), undefined);
});

test('工具和技能的可指定范围取并集，省略清单时按交集，更新保留手工配置', async t => {
	const directory = temporaryDirectory(t);
	const runtime = testRuntime(t, { models: testSubMemberModels(), skillDefaultsPath: join(directory, 'skills.json'), toolDefaultsPath: join(directory, 'tools.json') });
	t.after(() => runtime.close());
	const skills = ['both', 'owner-only', 'default-only', 'neither'];
	for (const name of skills) runtime.skills.create(name, name, `# ${name}`);
	for (const name of ['both', 'default-only']) runtime.setSkillDefault(name, true);
	runtime.setToolDefault('view_image', { enabled: false });
	runtime.setToolDefault('manage_group', { enabled: true });
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS, 'shell', 'terminal'], skills: ['both', 'owner-only'] });
	const call = (args: Record<string, unknown>) => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: parent.memberId, signal, workingDirectory: parent.defaultWorkingDirectory!,
	}, args);
	const catalog = (await call({ action: 'catalog' })).value as Record<'tools' | 'skills', { name: string; enabled_by_default: boolean }[]>;
	for (const [field, names] of [['tools', ['shell', 'terminal', 'browser', 'view_image', 'manage_group', 'search_history']], ['skills', skills]] as const) {
		const [both, ownerOnly, defaultOnly, ...excluded] = names;
		const defaultEnabled = (name: string) => catalog[field].find(item => item.name === name)?.enabled_by_default;
		assert.deepEqual([both, ownerOnly, defaultOnly].map(defaultEnabled), [true, false, false]);
		for (const name of excluded) assert.equal(defaultEnabled(name), undefined, name);
	}
	const created = await call({ action: 'create' });
	assert.equal(created.result.isError, false, created.result.output);
	const id = (created.value as { member_id: string }).member_id;
	assert.deepEqual(runtime.members.requireAi(id).tools, ['shell']);
	assert.deepEqual(runtime.members.requireAi(id).skills, ['both']);
	assert.match((await call({ action: 'update', member_id: id, skills: ['neither'] })).result.output, /Cannot assign skills/);
	assert.match((await call({ action: 'update', member_id: id, tools: ['search_history'] })).result.output, /Cannot assign tools/);
	const updated = await call({ action: 'update', member_id: id, tools: ['terminal', 'browser'], skills: ['owner-only', 'default-only'] });
	assert.equal(updated.result.isError, false, updated.result.output);
	assert.deepEqual(runtime.members.requireAi(id).tools, ['terminal', 'browser']);
	assert.deepEqual(runtime.members.requireAi(id).skills, ['owner-only', 'default-only']);
	runtime.memberFolders.update(id, { definition: { tools: ['browser', 'manage_group'], skills: ['default-only', 'neither'] } });
	const before = runtime.members.requireAi(id);
	for (const list of [{ tools: ['terminal', 'manage_group'] }, { tools: ['terminal', 'view_image'] }, { skills: ['both', 'neither'] }]) {
		const rejected = await call({ action: 'update', member_id: id, description: '整次不应写入', ...list });
		assert.equal(rejected.result.isError, true);
		assert.match(rejected.result.output, /Cannot assign/);
		assert.deepEqual(runtime.members.requireAi(id), before);
	}
	const replaced = await call({ action: 'update', member_id: id, tools: [], skills: [] });
	assert.equal(replaced.result.isError, false, replaced.result.output);
	assert.deepEqual(runtime.members.requireAi(id).tools, ['manage_group']);
	assert.deepEqual(runtime.members.requireAi(id).skills, ['neither']);
});

test('取名期间出现同名目录时改名，保留外部目录', async t => {
	const runtime = testRuntime(t, { models: testSubMemberModels() });
	t.after(() => runtime.close());
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const { memberFolders } = runtime;
	const apply = memberFolders.applyFiles.bind(memberFolders);
	let occupied = '';
	t.mock.method(memberFolders, 'applyFiles', (...args: Parameters<typeof apply>) => {
		const target = args[1][0];
		if (args[0] === 'sub_member_create' && target && 'name' in target && !occupied) {
			occupied = target.name;
			const folder = join(memberFolders.directory, occupied);
			mkdirSync(folder);
			writeFileSync(join(folder, 'user.txt'), 'keep');
		}
		return apply(...args);
	});
	const created = await runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: parent.memberId, signal, workingDirectory: parent.defaultWorkingDirectory!,
	}, { action: 'create' });
	assert.equal(created.result.isError, false, created.result.output);
	assert.ok(occupied);
	assert.notEqual((created.value as { name: string }).name, occupied);
	assert.equal(readFileSync(join(memberFolders.directory, occupied, 'user.txt'), 'utf8'), 'keep');
	assert.equal(runtime.members.findByName(occupied), undefined);
	assert.equal(runtime.db.all('SELECT 1 FROM pending_file_operations').length, 0);
});

test('已有成员看到一次下属身份规则的更新说明，describe 返回现行规则及参数', async t => {
	const requests: IModelRequest[] = [];
	const client: IModelClient = { async respond(request) {
		requests.push(request);
		return { output: requests.length === 2 ? [{ type: 'function_call', name: 'more_tools', call_id: 'describe-sub-members',
			arguments: JSON.stringify({ action: 'describe', tool_name: SUB_MEMBERS }) }] : [], usage: undefined };
	} };
	const runtime = testRuntime(t, { models: testModels(), modelClient: client });
	t.after(() => runtime.close());
	const { memberId } = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const oldSummary = 'Create and manage AI members you created. Use catalog to see assignable tools and skills, including new-member defaults you do not have. Use prompt for lasting responsibilities and working style. Send temporary assignments with send_message.';
	const available = runtime.tools.available.bind(runtime.tools);
	const oldTools = t.mock.method(runtime.tools, 'available', (id: string) => available(id).map(tool =>
		tool.name === SUB_MEMBERS ? { ...tool, description: oldSummary } : tool));
	runtime.runs.start();
	runtime.timeline.appendUserInput(memberId, { text: '先用旧版工具说明' });
	await runtime.runs.idle();
	assert.ok(requests[0]?.tools.find(tool => tool.name === 'more_tools')?.description.split('\n').includes(`- ${SUB_MEMBERS}: ${oldSummary}`));

	oldTools.mock.restore();
	runtime.timeline.appendUserInput(memberId, { text: '查看下属工具的现行定义' });
	await runtime.runs.idle();
	assert.equal(requests.length, 3);
	const updates = runtime.timeline.all(memberId).filter(item => item.kind === 'change_notice');
	assert.equal(updates.length, 1);
	assert.equal(updates[0]!.wakes, false);
	const summaryLine = updates[0]!.notice.text.split('\n').find(line => line.startsWith(`- ${SUB_MEMBERS}: `));
	assert.ok(summaryLine);
	assert.match(summaryLine, subMembersSummary);
	for (const request of requests.slice(1)) assert.ok(JSON.stringify(request.input).includes(summaryLine));

	const described = requests[2]!.input.find((item: { call_id?: string; type?: string }) =>
		item.type === 'function_call_output' && item.call_id === 'describe-sub-members') as { output: string } | undefined;
	assert.ok(described);
	const [body, schema] = described.output.split('\n\nParameters (JSON Schema):\n');
	assert.ok(body);
	const [heading, summary] = body.split('\n\n');
	assert.equal(heading, `Tool | ${SUB_MEMBERS}`);
	assert.equal(`- ${SUB_MEMBERS}: ${summary}`, summaryLine);
	assert.match(body, /\bAfter creation\b[^.]*\bname and member_id\b[^.]*\breturned by create\b/i);
	assert.match(body, /\bDo not\b[^.]*\bchoose or preassign names\b[^.]*\bredefine\b[^.]*\bidentity\b/i);
	assert.match(body, /\bcreated each member\b.*\btwo-way direct messaging\b.*\bapproval policies\b/i);
	assert.match(body, /\bindependent memory and context\b[^.]*\bno inheritance\b/i);
	assert.match(body, /\bcatalog\b[^.]*\btools and skills\b[^.]*\bnew-member defaults\b/i);
	assert.match(body, /\bsub_members and manage_group\b[^.]*\bcannot be assigned\b/i);

	assert.ok(schema);
	const parameters = JSON.parse(schema.split('\n\nReturn type in run_tool_script:')[0]!) as {
		additionalProperties: boolean; properties: Record<string, { type: string | string[]; description: string; additionalProperties?: boolean; required?: string[]; enum?: (string | null)[] }>;
	};
	assert.equal(parameters.additionalProperties, false);
	assert.equal(Object.hasOwn(parameters.properties, 'name'), false);
	const { member_id, description, prompt, subdirectory, model, reasoning } = parameters.properties;
	assert.equal(model?.additionalProperties, false);
	assert.deepEqual(model?.required, ['provider', 'model']);
	assert.deepEqual(reasoning?.type, ['string', 'null']);
	assert.deepEqual(reasoning?.enum, ['low', 'medium', 'high', 'xhigh', 'max', null]);
	assert.match(reasoning!.description, /null to follow the global default/i);
	assert.match(reasoning!.description, /omit on update to keep the current setting/i);
	assert.match(member_id!.description, /\bmember_id returned by create\b/i);
	assert.match(description!.description, /\bresponsibilities\b.*\bDo not\b[^.]*\bas a name\b/i);
	assert.match(description!.description, /single-line.*120 weighted units.*printable ASCII: 1 each.*others: 4 each.*30 Chinese characters/i);
	assert.match(description!.description, /detailed responsibilities in prompt/i);
	assert.doesNotMatch(description!.description, /\bexample\b|e\.g\./i);
	assert.match(prompt!.description, /\blong-term responsibilities\b.*\bexpertise\b.*\bworking style\b/i);
	assert.match(prompt!.description, /\bruntime\b[^.]*\bname, ID, and identity\b/i);
	assert.match(prompt!.description, /\bDo not\b[^.]*\bname the member\b[^.]*\bredefine its identity\b/i);
	assert.match(prompt!.description, /\btemporary assignments\b[^.]*\bsend_message\b/i);
	assert.doesNotMatch(prompt!.description, /\breturned by create\b/i);
	assert.match(subdirectory!.description, /\bcurrent working directory\b.*\brelative path\b.*\bexisting subdirectory\b/i);
	assert.match(subdirectory!.description, /\bomit\b[^.]*\bcurrent working directory on create\b[^.]*\bkeep\b[^.]*\bon update\b/i);
});

test('下属备注按去除首尾空白后的权重校验，创建和更新都接受边界值，空串可清除', async t => {
	const runtime = testRuntime(t, { models: testSubMemberModels() });
	t.after(() => runtime.close());
	const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const call = (args: Record<string, unknown>) => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: owner.memberId, signal, workingDirectory: owner.defaultWorkingDirectory!,
	}, args);
	const chinese = '中'.repeat(30);
	const created = await call({ action: 'create', description: `  ${chinese}\n` });
	assert.equal(created.result.isError, false, created.result.output);
	const { member_id } = created.value as { member_id: string };
	const child = () => runtime.members.requireAi(member_id);
	assert.equal(child().description, chinese);
	for (const description of ['A'.repeat(120), '中'.repeat(29) + 'A B!', '🙂'.repeat(30), '']) {
		const updated = await call({ action: 'update', member_id, description });
		assert.equal(updated.result.isError, false, updated.result.output);
		assert.equal(child().description, description);
	}
	for (const description of ['A'.repeat(121), chinese + 'A', '一\r二', '一\n二']) {
		const rejected = await call({ action: 'update', member_id, description, prompt: '不能写入' });
		assert.equal(rejected.result.isError, true);
		assert.match(rejected.result.output, /description.*备注.*精简为一行.*prompt/);
		assert.equal(child().description, '');
		assert.equal(child().prompt, '');
	}
});

test('more_tools 创建或更新下属时，超长和换行备注在审批前被拒绝，不写入其他字段', async t => {
	const calls: Record<string, unknown>[] = [{ action: 'create', description: '中'.repeat(31) }];
	let index = 0;
	const client: IModelClient = { async respond() {
		const args = calls[index++];
		return { output: args ? [{ type: 'function_call', name: 'more_tools', call_id: `note-${index}`,
			arguments: JSON.stringify({ action: 'call', tool_name: SUB_MEMBERS, arguments: args }) }] : [], usage: undefined };
	} };
	const runtime = testRuntime(t, { models: testSubMemberModels(), modelClient: client });
	t.after(() => runtime.close());
	const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const created = await runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: owner.memberId, signal, workingDirectory: owner.defaultWorkingDirectory!,
	}, { action: 'create', description: '原备注', prompt: '原职责' });
	assert.equal(created.result.isError, false, created.result.output);
	const { member_id } = created.value as { member_id: string };
	calls.push({ action: 'update', member_id, description: '一\r\n二', prompt: '不能写入' });
	// 如果校验回退到审批之后，也要让测试结束并明确报出多余的审批。
	runtime.events.subscribe(({ event }) => {
		if (event.type === 'approval.changed' && runtime.approvals.list({ pendingOnly: true }).some(item => item.approvalId === event.approvalId)) {
			runtime.approvals.approve(event.approvalId);
		}
	});
	runtime.runs.start();
	runtime.timeline.appendUserInput(owner.memberId, { text: '检查下属备注' });
	await runtime.runs.idle();
	assert.deepEqual(runtime.approvals.list(), []);
	const history = JSON.stringify(runtime.timeline.all(owner.memberId));
	assert.match(history, /备注过长[^。]*。请将备注精简为一行，详细职责写入 prompt/);
	assert.match(history, /备注不能换行。请将备注精简为一行，详细职责写入 prompt/);
	assert.equal(runtime.members.list().length, 2);
	const child = runtime.members.requireAi(member_id);
	assert.deepEqual([child.description, child.prompt], ['原备注', '原职责']);
});

test('more_tools 转发下属工具，审批期间撤权后不执行写入', async t => {
	let count = 0;
	const client: IModelClient = { async respond() {
		return { output: count++ === 0 ? [{ type: 'function_call', name: 'more_tools', call_id: 'c1',
			arguments: JSON.stringify({ action: 'call', tool_name: SUB_MEMBERS, arguments: { action: 'create' } }) }] : [], usage: undefined };
	} };
	const runtime = testRuntime(t, { models: testSubMemberModels(), modelClient: client });
	t.after(() => runtime.close());
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	let approved = 0;
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'approval.changed' || approved > 0 || runtime.approvals.list({ pendingOnly: true }).length === 0) return;
		approved++;
		runtime.memberFolders.update(parent.memberId, { definition: { tools: [] } });
		runtime.approvals.approve(event.approvalId);
	});
	runtime.runs.start();
	runtime.timeline.appendUserInput(parent.memberId, { text: '请创建一个协作者' });
	await runtime.runs.idle();
	assert.equal(approved, 1);
	assert.equal(runtime.members.list().length, 1);
	assert.match(JSON.stringify(runtime.timeline.all(parent.memberId)), /Tool not enabled for you/);
});

test('新成员的 more_tools 显示身份摘要，脚本只提示查说明，脚本创建仍仅审批一次', async t => {
	let firstRequest: IModelRequest | undefined;
	const client: IModelClient = { async respond(request) {
		if (firstRequest) return { output: [], usage: undefined };
		firstRequest = request;
		return { output: [{ type: 'function_call', name: 'run_tool_script', call_id: 'c1',
			arguments: JSON.stringify({ script: 'return await tools.sub_members({action: "create", tools: [], skills: []})' }) }], usage: undefined };
	} };
	const runtime = testRuntime(t, { models: testSubMemberModels(), modelClient: client });
	t.after(() => runtime.close());
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS, 'run_tool_script'] });
	const approvals: string[] = [];
	runtime.events.subscribe(({ event }) => {
		if (event.type !== 'approval.changed') return;
		const pending = runtime.approvals.list({ pendingOnly: true }).find(approval => approval.approvalId === event.approvalId);
		if (!pending) return;
		approvals.push(pending.toolName);
		runtime.approvals.approve(event.approvalId);
	});
	runtime.runs.start();
	runtime.timeline.appendUserInput(parent.memberId, { text: '建立协作者' });
	await runtime.runs.idle();
	assert.ok(firstRequest);
	assert.equal(firstRequest.tools.some(tool => tool.name === SUB_MEMBERS), false);
	const listing = firstRequest.tools.find(tool => tool.name === 'more_tools');
	assert.ok(listing);
	const summaryLine = listing.description.split('\n').find(line => line.startsWith(`- ${SUB_MEMBERS}: `));
	assert.ok(summaryLine);
	assert.match(summaryLine, subMembersSummary);
	assert.doesNotMatch(listing.description, /\breturned by create\b/i);
	const script = firstRequest.tools.find(tool => tool.name === 'run_tool_script');
	assert.ok(script);
	assert.match(script.description, /more_tools describe first: .*\bsub_members\b/);
	assert.doesNotMatch(script.description, /sub_members\(|runtime-assigned names and IDs/i);
	assert.deepEqual(approvals, [SUB_MEMBERS]);
	const child = runtime.db.get<{ member_id: string }>('SELECT member_id FROM members WHERE created_by_member_id = ?', parent.memberId);
	assert.ok(child);
	assert.deepEqual(runtime.members.requireAi(child.member_id).tools, []);
});

test('下属创建提交前回滚，双方配置、归属、审批和暂存都不落地', async t => {
	let runtime: Runtime;
	t.after(() => runtime.close());
	const directory = temporaryDirectory(t);
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testSubMemberModels() });
	runtime = open();
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS, 'shell'] });
	runtime.tools.setPolicy(parent.memberId, 'shell', 'ask');
	const section = runtime.memberPage.createSection('项目组', parent.memberId);
	const path = join(runtime.memberFolders.directory, parent.name, 'member.json');
	const original = readFileSync(path, 'utf8');
	const revision = runtime.events.currentRevision;
	const run = runtime.db.run.bind(runtime.db);
	let childId: string | undefined;
	t.mock.method(runtime.db, 'run', (...args: Parameters<typeof run>) => {
		const result = run(...args);
		if (args[0].startsWith('INSERT INTO pending_file_operations') && args[2] === 'sub_member_create') {
			const child = runtime.db.get<{ member_id: string }>('SELECT member_id FROM members WHERE created_by_member_id = ?', parent.memberId)!;
			childId = child.member_id;
			assert.deepEqual(runtime.memberPage.sections()[0]?.memberIds, [parent.memberId, childId]);
			assert.equal(runtime.tools.list(childId).find(tool => tool.name === 'shell')?.policy, 'ask');
			assert.equal(runtime.members.canDirectMessage(runtime.members.requireAi(parent.memberId), runtime.members.requireAi(childId)), true);
			throw new Error('interrupted before commit');
		}
		return result;
	});
	const call = () => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: parent.memberId, signal, workingDirectory: parent.defaultWorkingDirectory!,
	}, { action: 'create', tools: ['shell'] });
	await assert.rejects(call, /interrupted before commit/);
	assert.ok(childId);
	assert.equal(runtime.events.currentRevision, revision);
	for (let attempt = 0; attempt < 2; attempt++) {
		assert.deepEqual(runtime.members.list().map(member => member.memberId), [parent.memberId]);
		assert.deepEqual(runtime.memberPage.sections(), [section]);
		assert.equal(readFileSync(path, 'utf8'), original);
		assert.equal(runtime.db.get('SELECT 1 FROM tool_policies WHERE member_id = ?', childId), undefined);
		assert.equal(runtime.db.get('SELECT 1 FROM pending_file_operations'), undefined);
		assert.deepEqual(readdirSync(join(runtime.memberFolders.directory, '.pending-file-operations')), []);
		if (attempt === 0) {
			await runtime.close();
			runtime = open();
		}
	}
	const retried = await call();
	assert.equal(retried.result.isError, false, retried.result.output);
	assert.equal(runtime.members.list().length, 2);
});

for (const replaceCount of [0, 1, 2]) {
	test(`下属与双向私聊在替换 ${replaceCount} 个目标后中断，重启只完成一次`, async t => {
		let runtime: Runtime;
		t.after(() => runtime.close());
		const directory = temporaryDirectory(t);
		const open = () => new Runtime(join(directory, 'runtime.sqlite'), { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null, models: testSubMemberModels() });
		runtime = open();
		const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
		const id = parent.memberId;
		const path = join(runtime.memberFolders.directory, parent.name, 'member.json');
		const original = readFileSync(path, 'utf8');
		const files = runtime.memberFiles as unknown as { replaceTarget(staging: string, target: unknown): void };
		const replace = files.replaceTarget.bind(files);
		let replacements = 0;
		const initial = t.mock.method(files, 'replaceTarget', (staging: string, target: unknown) => {
			if (replacements === replaceCount) throw new Error('interrupted');
			replace(staging, target);
			if (++replacements === replaceCount && replaceCount === 2) throw new Error('interrupted');
		});
		const call = (args: Record<string, unknown>) => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
			memberId: id, signal, workingDirectory: parent.defaultWorkingDirectory!,
		}, args);
		assert.match((await call({ action: 'create', tools: [], skills: [] })).result.output, /interrupted/);
		assert.equal(runtime.db.all('SELECT 1 FROM pending_file_operations').length, 1);
		const childId = runtime.db.get<{ member_id: string }>('SELECT member_id FROM members WHERE created_by_member_id = ?', id)!.member_id;
		assert.ok(runtime.memberFiles.isBlocked(id));
		assert.ok(runtime.memberFiles.isBlocked(childId));
		if (replaceCount === 0) {
			assert.equal(readFileSync(path, 'utf8'), original);
			initial.mock.restore();
			const folder = join(runtime.memberFolders.directory, runtime.members.requireAi(childId).name);
			const userFile = join(folder, 'user.txt');
			mkdirSync(folder);
			writeFileSync(userFile, 'keep');
			runtime.memberFiles.recover();
			assert.equal(readFileSync(userFile, 'utf8'), 'keep');
			assert.equal(readFileSync(path, 'utf8'), original);
			assert.ok(runtime.memberFiles.isBlocked(childId));
			rmSync(folder, { recursive: true });
			t.mock.method(files, 'replaceTarget', (staging: string, target: unknown) => {
				if (replacements++ > 0) throw new Error('recovery interrupted');
				replace(staging, target);
			});
			runtime.memberFiles.recover();
			assert.equal(runtime.db.all('SELECT 1 FROM pending_file_operations').length, 1);
		}
		for (let round = 0; round < 2; round++) {
			await runtime.close();
			runtime = open();
			const child = runtime.members.requireAi(childId);
			assert.equal(runtime.members.canDirectMessage(runtime.members.requireAi(id), child), true);
			assert.equal(runtime.db.all('SELECT 1 FROM pending_file_operations').length, 0);
			assert.equal(runtime.members.list().length, 2);
			assert.deepEqual(readdirSync(join(runtime.memberFolders.directory, '.pending-file-operations')), []);
			assert.deepEqual(child.tools, []);
		}
	});
}

test('并发下属创建合并名单，创建者恢复保留归属，同名重建无法访问旧下属', async t => {
	const runtime = testRuntime(t, { models: testSubMemberModels() });
	t.after(() => runtime.close());
	const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const call = (id: string, args: Record<string, unknown>) => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: id, signal, workingDirectory: owner.defaultWorkingDirectory!,
	}, args);
	const created = await Promise.all([call(owner.memberId, { action: 'create' }), call(owner.memberId, { action: 'create' })]);
	for (const response of created) assert.equal(response.result.isError, false, response.result.output);
	const ids = created.map(response => (response.value as { member_id: string }).member_id);
	assert.equal(new Set(ids).size, 2);
	for (const id of ids) assert.ok(runtime.members.canDirectMessage(runtime.members.requireAi(owner.memberId), runtime.members.requireAi(id)));
	runtime.memberFolders.remove(owner.memberId);
	runtime.restoreMember(owner.memberId);
	const listed = (await call(owner.memberId, { action: 'list' })).value as { member_id: string }[];
	assert.deepEqual(new Set(listed.map(child => child.member_id)), new Set(ids));
	runtime.memberFolders.remove(owner.memberId);
	await runtime.purgeMember(owner.memberId);
	const replacement = addAi(runtime, owner.name, { tools: [SUB_MEMBERS] });
	assert.deepEqual((await call(replacement.memberId, { action: 'list' })).value, []);
	for (const id of ids) assert.equal(runtime.members.requireAi(id).deleted, false);
});

test('新下属沿用创建者当时的列表分组，和工作目录无关，后来可独立移动', async t => {
	const runtime = testRuntime(t, { models: testSubMemberModels() });
	t.after(() => runtime.close());
	const parent = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const section = runtime.memberPage.createSection('项目组', parent.memberId);
	const other = runtime.memberPage.createSection(parent.defaultWorkingDirectory!);
	const tool = runtime.tools.get(SUB_MEMBERS)!;
	const call = (args: Record<string, unknown>) => runtime.tools.runWithValue(tool, { memberId: parent.memberId, signal, workingDirectory: parent.defaultWorkingDirectory! }, args);
	const create = async () => {
		const created = await call({ action: 'create' });
		assert.equal(created.result.isError, false, created.result.output);
		return (created.value as { member_id: string }).member_id;
	};
	const events: string[] = [];
	runtime.events.subscribe(({ event }) => events.push(event.type));
	const child = await create();
	assert.deepEqual(runtime.memberPage.sections().map(row => row.memberIds), [[parent.memberId, child], []]);
	assert.equal(events.filter(type => type === 'memberSections.changed').length, 1);
	assert.deepEqual(runtime.groups.listActive(), []);

	runtime.memberPage.moveMember(parent.memberId, null);
	events.length = 0;
	const ungrouped = await create();
	assert.deepEqual(runtime.memberPage.sections().map(row => row.memberIds), [[child], []]);
	assert.ok(!events.includes('memberSections.changed'));
	assert.notEqual(ungrouped, child);

	runtime.memberPage.moveMember(child, other.sectionId);
	runtime.memberPage.moveMember(parent.memberId, section.sectionId);
	const updated = await call({ action: 'update', member_id: child, description: '新任务' });
	assert.equal(updated.result.isError, false, updated.result.output);
	assert.deepEqual(runtime.memberPage.sections().map(row => row.memberIds), [[parent.memberId], [child]]);
});

const modelRef = (provider: string, model: string) => ({ provider, model });
const firstModel = modelRef('first', 'shared');
const secondModel = modelRef('second', 'shared');
const deniedModel = modelRef('private', 'shared');
function allocationFixture() {
	const providers = [{ ...firstModel, name: 'FIRST_ALIAS', allow: true }, { ...secondModel, name: 'SECOND_ALIAS', allow: true }, { ...deniedModel, name: 'PRIVATE_ALIAS', allow: false }]
		.map(({ provider, model, name, allow }) => ({
			id: provider, name, apiKey: 'test-key-not-for-catalog', baseUrl: 'http://127.0.0.1:1',
			models: [{ model, displayName: 'PRIVATE_DISPLAY', ...(provider === 'first' && { contextWindow: 200_000, vision: true }), allowMemberAllocation: allow },
				...(allow ? [] : [{ model: 'PRIVATE_MODEL' }])],
		}));
	const base = { defaultModel: deniedModel, defaultReasoning: 'medium', providers };
	let stored: unknown = base;
	return { base, config: new ModelConfig(() => stored, value => stored = value) };
}

test('下属模型目录仅给出已授权模型的最小元数据；普通默认模型从不回退使用', async t => {
	const { base, config } = allocationFixture();
	const runtime = testRuntime(t, { models: config });
	t.after(() => runtime.close());
	const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const call = (args: Record<string, unknown>) => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId: owner.memberId, signal, workingDirectory: owner.defaultWorkingDirectory!,
	}, args);
	const catalog = await call({ action: 'catalog' });
	assert.doesNotMatch(catalog.result.output, /ALIAS|DISPLAY|PRIVATE_MODEL|"private"|test-key|127\.0\.0\.1/i);
	const { models, default_model } = catalog.value as { models: object[]; default_model: unknown };
	assert.deepEqual(models, [{ ...firstModel, context_window: 200_000, vision: true }, { ...secondModel, context_window: null, vision: false }]);
	assert.equal(default_model, null);
	const ownerPath = join(runtime.memberFolders.directory, owner.name, 'member.json');
	const original = readFileSync(ownerPath, 'utf8');
	assert.match((await call({ action: 'create' })).result.output, /Specify a model from catalog/);
	assert.match((await call({ action: 'create', model: deniedModel })).result.output, /Cannot assign/);
	for (const model of [null, 'shared', { provider: 'first' }, { ...firstModel, name: 'shared' }, { ...firstModel, model: ' ' }]) {
		assert.match((await call({ action: 'create', model })).result.output, /model must contain exactly/);
	}
	assert.match((await call({ action: 'create', model: firstModel, reasoning: 'off' })).result.output, /reasoning must be one of/);
	config.update({ ...base, providers: base.providers.map(provider => ({ ...provider,
		models: provider.models.map(entry => ({ ...entry, allowMemberAllocation: false })),
	})) });
	assert.match((await call({ action: 'create' })).result.output, /No assignable model is available.*Settings/);
	const empty = (await call({ action: 'catalog' })).value as { models: object[]; default_model: unknown };
	assert.deepEqual([empty.models, empty.default_model], [[], null]);
	assert.equal(readFileSync(ownerPath, 'utf8'), original);
	assert.deepEqual(runtime.members.list().map(member => member.memberId), [owner.memberId]);
	assert.equal(runtime.db.get('SELECT 1 FROM pending_file_operations'), undefined);
	const manual = addAi(runtime, '浮云');
	assert.equal(manual.model, null);
	assert.equal(runtime.models.resolve(manual.model).provider.id, deniedModel.provider);
});

test('下属创建固定模型，撤权不影响已配置成员或局部更新，思考强度可独立调整', async t => {
	const { base, config } = allocationFixture();
	config.update({ ...base, defaultSubMemberModel: firstModel });
	const runtime = testRuntime(t, { models: config });
	t.after(() => runtime.close());
	const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const other = addAi(runtime, '浮云', { tools: [SUB_MEMBERS], model: { provider: deniedModel.provider, name: deniedModel.model } });
	const call = (args: Record<string, unknown>, memberId = owner.memberId) => runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
		memberId, signal, workingDirectory: owner.defaultWorkingDirectory!,
	}, args);
	const succeeds = async (args: Record<string, unknown>) => {
		const result = await call(args);
		assert.equal(result.result.isError, false, result.result.output);
		return result.value as { member_id: string; name: string; model: unknown; reasoning: unknown; effective_reasoning: unknown; prompt: string };
	};
	const child = await succeeds({ action: 'create', prompt: '原职责' });
	const path = join(runtime.memberFolders.directory, child.name, 'member.json');
	const saved = () => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
	assert.deepEqual(saved()['model'], { provider: firstModel.provider, name: firstModel.model });
	assert.equal(Object.hasOwn(saved(), 'reasoning'), false);
	assert.deepEqual([child.model, child.reasoning, child.effective_reasoning], [firstModel, null, 'medium']);
	config.update({ ...base, defaultReasoning: 'high', defaultSubMemberModel: secondModel });
	const target = { member_id: child.member_id };
	const get = () => succeeds({ action: 'get', ...target });
	const fetched = await get();
	assert.deepEqual([fetched.model, fetched.effective_reasoning], [firstModel, 'high']);
	assert.deepEqual((await succeeds({ action: 'create' })).model, secondModel);
	const revoked = { ...base, providers: base.providers.map(provider => provider.id === firstModel.provider
		? { ...provider, models: provider.models.map(model => ({ ...model, allowMemberAllocation: false })) } : provider) };
	config.update(revoked);
	assert.deepEqual((await succeeds({ action: 'update', ...target, description: '局部更新' })).model, firstModel);
	assert.equal(runtime.models.resolve(runtime.members.requireAi(child.member_id).model).provider.id, firstModel.provider);
	const old = saved();
	for (const args of [{ model: firstModel, prompt: '不能写入' }, { model: deniedModel, reasoning: 'max' }, { model: secondModel, reasoning: 'null' }, { model: null, reasoning: null }]) {
		assert.equal((await call({ action: 'update', ...target, ...args })).result.isError, true);
		assert.deepEqual(saved(), old);
		assert.equal((await get()).prompt, '原职责');
	}
	for (const id of [owner.memberId, other.memberId]) {
		assert.match((await call({ action: 'update', member_id: id, model: secondModel })).result.output, /No subordinate/);
	}
	assert.match((await call({ action: 'update', ...target, reasoning: 'max' }, other.memberId)).result.output, /No subordinate/);
	for (const reasoning of ['low', 'medium', 'high', 'xhigh', 'max']) {
		const changed = await succeeds({ action: 'update', ...target, reasoning });
		assert.deepEqual([changed.model, changed.reasoning, changed.effective_reasoning], [firstModel, reasoning, reasoning]);
		assert.equal(saved()['reasoning'], reasoning);
	}
	assert.equal((await call({ action: 'update', ...target, model: deniedModel, reasoning: null })).result.isError, true);
	assert.equal(saved()['reasoning'], 'max');
	assert.equal((await succeeds({ action: 'update', ...target, model: secondModel })).reasoning, 'max');
	assert.deepEqual(saved()['model'], { provider: secondModel.provider, name: secondModel.model });
	config.update({ ...revoked, defaultSubMemberModel: null, defaultReasoning: null });
	const explicit = await succeeds({ action: 'create', model: secondModel, reasoning: 'low' });
	assert.deepEqual([explicit.model, explicit.reasoning, explicit.effective_reasoning], [secondModel, 'low', 'low']);
	const noEffort = await succeeds({ action: 'create', model: secondModel });
	assert.deepEqual([noEffort.reasoning, noEffort.effective_reasoning], [null, null]);
});

test('下属 reasoning: null 清除单独设置并持续跟随全局，保留已撤权的原模型', async t => {
	const { base, config } = allocationFixture();
	const runtime = testRuntime(t, { models: config });
	t.after(() => runtime.close());
	const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
	const call = async (args: Record<string, unknown>) => {
		const result = await runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
			memberId: owner.memberId, signal, workingDirectory: owner.defaultWorkingDirectory!,
		}, args);
		assert.equal(result.result.isError, false, result.result.output);
		return result.value as { member_id: string; name: string; model: unknown; reasoning: unknown; effective_reasoning: unknown };
	};
	const child = await call({ action: 'create', model: firstModel, reasoning: null });
	const path = join(runtime.memberFolders.directory, child.name, 'member.json');
	const saved = () => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
	const target = { member_id: child.member_id };
	assert.deepEqual([child.reasoning, child.effective_reasoning], [null, 'medium']);
	assert.equal(Object.hasOwn(saved(), 'reasoning'), false);
	await call({ action: 'update', ...target, reasoning: 'max' });
	const before = saved();
	assert.equal(before.reasoning, 'max');
	const revoked = { ...base, providers: base.providers.map(provider => ({ ...provider,
		models: provider.models.map(entry => ({ ...entry, allowMemberAllocation: false })),
	})) };
	config.update(revoked);
	const reset = await call({ action: 'update', ...target, reasoning: null });
	assert.deepEqual([reset.model, reset.reasoning, reset.effective_reasoning], [firstModel, null, 'medium']);
	delete before.reasoning;
	assert.deepEqual(saved(), before);
	for (const defaultReasoning of ['high', null]) {
		config.update({ ...revoked, defaultReasoning });
		const fetched = await call({ action: 'get', ...target });
		assert.deepEqual([fetched.model, fetched.reasoning, fetched.effective_reasoning], [firstModel, null, defaultReasoning]);
	}
});

for (const action of ['create', 'update'] as const) {
	test(`下属 ${action} 审批期间${action === 'create' ? '切换默认模型' : '删除显式模型供应商'}时不写入`, async t => {
		const { config, base } = allocationFixture();
		config.update({ ...base, defaultSubMemberModel: firstModel });
		let args: Record<string, unknown> = { action };
		let calls = 0;
		const client: IModelClient = { async respond() {
			return { output: calls++ === 0 ? [{ type: 'function_call', name: 'more_tools', call_id: 'allocation',
				arguments: JSON.stringify({ action: 'call', tool_name: SUB_MEMBERS, arguments: args }) }] : [], usage: undefined };
		} };
		const runtime = testRuntime(t, { models: config, modelClient: client });
		t.after(() => runtime.close());
		const owner = addAi(runtime, '明月', { tools: [SUB_MEMBERS] });
		if (action === 'update') {
			const created = await runtime.tools.runWithValue(runtime.tools.get(SUB_MEMBERS)!, {
				memberId: owner.memberId, signal, workingDirectory: owner.defaultWorkingDirectory!,
			}, { action: 'create' });
			assert.equal(created.result.isError, false, created.result.output);
			args = { action, member_id: (created.value as { member_id: string }).member_id, model: secondModel, prompt: '不能写入', reasoning: 'max' };
		}
		const files = () => runtime.members.list().map(member => readFileSync(join(runtime.memberFolders.directory, member.name, 'member.json'), 'utf8'));
		const before = files();
		let approved = 0;
		runtime.events.subscribe(({ event }) => {
			if (event.type !== 'approval.changed' || approved > 0 || runtime.approvals.list({ pendingOnly: true }).length === 0) return;
			approved++;
			if (action === 'create') config.update({ ...base, defaultSubMemberModel: secondModel });
			else config.update({ ...base, providers: base.providers.filter(provider => provider.id !== secondModel.provider) });
			runtime.approvals.approve(event.approvalId);
		});
		runtime.runs.start();
		runtime.timeline.appendUserInput(owner.memberId, { text: '管理协作者' });
		await runtime.runs.idle();
		assert.equal(approved, 1);
		assert.match(JSON.stringify(runtime.timeline.all(owner.memberId)), action === 'create' ? /default model.*changed while/ : /Cannot assign this model/);
		assert.deepEqual(files(), before);
		if (action === 'update') assert.equal(runtime.members.requireAi(args['member_id'] as string).prompt, '');
	});
}
