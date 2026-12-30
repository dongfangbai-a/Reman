import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addAi, temporaryDirectory, testRuntime } from '../testing.ts';

test('成员文件夹：新建、更新；有误时保持上一次的配置；删除后软删除并离开群聊，同名文件夹不读取', async t => {
	const runtime = testRuntime(t);
	const folders = runtime.memberFolders;
	const write = (name: string, json: string, prompt?: string) => {
		mkdirSync(join(folders.directory, name), { recursive: true });
		writeFileSync(join(folders.directory, name, 'member.json'), json);
		if (prompt !== undefined) writeFileSync(join(folders.directory, name, 'prompt.md'), prompt);
	};
	const human = runtime.members.createHuman('张三');
	write('沈安', JSON.stringify({ description: '主持人', directMessage: { allow: ['陈屿', '不存在'] }, tools: ['shell'] }), '你是主持人\n');
	write('陈屿', JSON.stringify({ directMessage: 'all' }));
	write('顾宁', JSON.stringify({ foo: 1 }));
	write('张三', '{}');
	folders.sync();

	const statuses = () => Object.fromEntries(folders.snapshot().folders.map(state => [state.name, `${state.status}:${state.issues.join('；')}`]));
	assert.deepEqual(statuses(), {
		张三: 'error:名字已被真人「张三」使用',
		沈安: 'warning:私聊名单中的「不存在」不是现有的 AI 成员，已忽略',
		陈屿: 'ok:',
		顾宁: 'warning:已忽略未知字段 foo',
	});
	const host = runtime.members.findByName('沈安')!;
	const alice = runtime.members.findByName('陈屿')!;
	assert.equal(runtime.members.findByName('顾宁')?.type, 'ai');
	assert.deepEqual([host.description, host.prompt, host.tools, host.directMessage], ['主持人', '你是主持人', ['shell'], { mode: 'allow', memberIds: [alice.memberId] }]);
	assert.ok(runtime.tools.available(host.memberId).some(tool => tool.name === 'send_message'));
	assert.ok(runtime.tools.available(host.memberId).some(tool => tool.name === 'search_history'));
	assert.ok(!runtime.tools.available(host.memberId).some(tool => tool.name === 'view_image'));
	assert.match(readFileSync(join(folders.directory, 'INDEX.md'), 'utf8'), /\| 沈安 \| M_\w+ \| 主持人 \| 有警告：/);

	// 文件写错了：成员保持上一次正确的配置。
	write('沈安', JSON.stringify({ description: 1 }));
	folders.sync();
	assert.equal(statuses()['沈安'], 'error:description 必须是字符串');
	assert.equal(runtime.members.get(host.memberId)!.description, '主持人');

	// 删掉文件夹：软删除，它建的群聊解散，所在的其他群聊里它退出。
	const own = runtime.groups.create(host.memberId, '狼人群', [alice.memberId, human.memberId]);
	const other = runtime.groups.create(alice.memberId, '大厅', [host.memberId]);
	rmSync(join(folders.directory, '沈安'), { recursive: true });
	folders.sync();
	assert.equal(runtime.members.get(host.memberId)!.deleted, true);
	assert.equal(runtime.groups.get(own.groupId)!.dissolved, true);
	assert.deepEqual(runtime.groups.get(other.groupId)!.members.map(membership => membership.memberId), [alice.memberId]);

	// 同名文件夹再出现：不读取，名字还被已删除的成员占着，只能在网页端恢复。
	write('沈安', '{}');
	folders.sync();
	assert.equal(statuses()['沈安'], 'error:与已删除的成员同名：如需恢复该成员，请在网页端成员页的「已删除」中恢复；如需新建成员，请更换名字');
	assert.equal(folders.snapshot().folders.find(state => state.name === '沈安')!.memberId, null);
	assert.equal(runtime.members.get(host.memberId)!.deleted, true);
	await runtime.close();
});

test('删除和恢复：恢复时用存的成员文件生成文件夹（头像不存，恢复后没有），群聊、关注、定时照删除前；已有同名文件夹时用文件夹里的', async t => {
	const runtime = testRuntime(t);
	const { members, groups, reminders, timeline } = runtime;
	const folders = runtime.memberFolders;
	const human = members.createHuman('张三');
	const host = folders.create('沈安', { definition: { description: '主持人', tools: ['shell'] }, prompt: '你是主持人' });
	const alice = addAi(runtime, '陈屿');
	const bob = addAi(runtime, '顾宁');
	runtime.memories.write(host.memberId, '记住 A', false);
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	assert.notEqual(folders.setAvatar(host.memberId, png).avatar, null);
	const own = groups.create(host.memberId, '狼人群', [alice.memberId, human.memberId, bob.memberId]);
	groups.setWatching(own.groupId, alice.memberId, true, 'self');
	const hall = groups.create(alice.memberId, '大厅', [host.memberId]);
	groups.setWatching(hall.groupId, host.memberId, true, 'self');
	const temporary = groups.create(alice.memberId, '临时', [host.memberId]);
	const reminder = reminders.add(host.memberId, { delay_seconds: 60, note: '提醒' });
	const groupEvents = (memberId: string) => timeline.all(memberId).flatMap(item => item.kind === 'group_event' ? [[item.event.type, item.event.groupName, item.wakes]] : []);
	const memberIds = (groupId: string) => groups.get(groupId)!.members.map(membership => membership.memberId).sort();
	const path = join(folders.directory, '沈安');
	const definition = readFileSync(join(path, 'member.json'), 'utf8');

	folders.remove(host.memberId);
	const deleted = members.get(host.memberId)!;
	assert.equal(existsSync(path), false);
	assert.ok(deleted.deleted && deleted.deletedAt !== null && !deleted.purged && deleted.avatar === null);
	assert.deepEqual(deleted.deletion, {
		dissolvedGroups: [{ groupId: own.groupId, name: '狼人群' }],
		leftGroups: [{ groupId: hall.groupId, name: '大厅' }, { groupId: temporary.groupId, name: '临时' }],
		reminders: 1,
	});
	assert.deepEqual(groupEvents(alice.memberId).at(-1), ['dissolved', '狼人群', false]);
	assert.match(readFileSync(join(folders.directory, 'INDEX.md'), 'utf8'), new RegExp(`## 已删除的成员[^]*\\| 沈安 \\| ${host.memberId} \\|`));
	assert.throws(() => addAi(runtime, '沈安'), /成员名「沈安」与已删除的成员同名/);
	// 删除期间定时不触发。
	runtime.db.run('UPDATE reminders SET next_at = ? WHERE reminder_id = ?', Date.now() - 5000, reminder.reminderId);
	reminders.check();
	assert.equal(reminders.list(host.memberId).length, 1);
	// 删除期间顾宁也被删了：它还在已解散的狼人群里，狼人群恢复时它要退出，等它自己恢复时再加回来。
	folders.remove(bob.memberId);
	groups.dissolve(alice.memberId, temporary.groupId);

	const restored = runtime.restoreMember(host.memberId);
	assert.deepEqual([restored.deleted, restored.description, restored.tools, restored.avatar, restored.deletion], [false, '主持人', ['shell'], null, null]);
	assert.equal(readFileSync(join(path, 'member.json'), 'utf8'), definition);
	assert.equal(readFileSync(join(path, 'prompt.md'), 'utf8'), '你是主持人\n');
	assert.equal(readFileSync(join(path, 'memory.md'), 'utf8'), '记住 A\n');
	assert.equal(existsSync(join(path, 'avatar.png')), false);
	assert.equal(groups.get(own.groupId)!.dissolved, false);
	assert.deepEqual(memberIds(own.groupId), [host.memberId, alice.memberId, human.memberId].sort());
	assert.equal(groups.get(own.groupId)!.members.find(membership => membership.memberId === alice.memberId)!.watching, true);
	assert.deepEqual(groupEvents(alice.memberId).slice(-1), [['restored', '狼人群', false]]);
	assert.deepEqual(memberIds(hall.groupId), [alice.memberId, host.memberId].sort());
	assert.equal(groups.get(hall.groupId)!.members.find(membership => membership.memberId === host.memberId)!.watching, true);
	assert.ok(!memberIds(temporary.groupId).includes(host.memberId));
	assert.deepEqual(members.get(bob.memberId)!.deletion!.leftGroups, [{ groupId: own.groupId, name: '狼人群' }]);
	// 删除期间错过的定时补触发一次，写明晚了多久。
	const fired = timeline.all(host.memberId).filter(item => item.kind === 'reminder');
	assert.equal(fired.length, 1);
	assert.ok(fired[0]!.kind === 'reminder' && fired[0]!.reminder.lateMs >= 5000);
	assert.deepEqual(reminders.list(host.memberId), []);
	assert.doesNotMatch(readFileSync(join(folders.directory, 'INDEX.md'), 'utf8'), /\| 沈安 \| M_\w+ \| \d/);

	runtime.restoreMember(bob.memberId);
	assert.deepEqual(memberIds(own.groupId), [host.memberId, alice.memberId, human.memberId, bob.memberId].sort());

	// 已有同名文件夹（例如从回收站还原了）：用文件夹里的内容。
	folders.remove(host.memberId);
	mkdirSync(path);
	writeFileSync(join(path, 'member.json'), JSON.stringify({ description: '还原的' }));
	folders.sync();
	assert.equal(folders.snapshot().folders.find(state => state.name === '沈安')!.status, 'error');
	assert.equal(runtime.restoreMember(host.memberId).description, '还原的');
	assert.equal(folders.snapshot().folders.find(state => state.name === '沈安')!.status, 'ok');
	assert.throws(() => runtime.restoreMember(host.memberId), /未被删除/);
	await runtime.close();
});

test('彻底删除：删掉只属于成员的数据，对话里的消息保留；名字空出来，同名的是新成员', async t => {
	const runtime = testRuntime(t);
	const { members, messages, reminders, timeline } = runtime;
	const human = members.createHuman('张三');
	const host = addAi(runtime, '沈安');
	const target = { kind: 'direct', memberId: host.memberId } as const;
	messages.send(human.memberId, target, '你好');
	reminders.add(host.memberId, { delay_seconds: 60, note: '提醒' });
	runtime.tools.setPolicy(host.memberId, 'shell', 'allow');
	// 计划指着时间线里的条目。
	runtime.plans.update(host.memberId, [{ text: '订会议室', status: 'pending' }], timeline.all(host.memberId)[0]!.itemId);
	await assert.rejects(runtime.purgeMember(host.memberId), /未被删除/);

	runtime.memberFolders.remove(host.memberId);
	assert.ok(timeline.all(host.memberId).length > 0);
	await runtime.purgeMember(host.memberId);
	const purged = members.get(host.memberId)!;
	assert.deepEqual([purged.name, purged.deleted, purged.purged, purged.deletion], ['沈安', true, true, null]);
	assert.deepEqual(timeline.all(host.memberId), []);
	assert.deepEqual(reminders.list(host.memberId), []);
	assert.deepEqual(runtime.plans.get(host.memberId), { items: [], updatedAt: null });
	assert.equal(runtime.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM tool_policies WHERE member_id = ?', host.memberId)!.count, 0);
	assert.deepEqual(messages.list(human.memberId, target).map(message => message.text), ['你好']);
	assert.equal(members.findByName('沈安'), undefined);
	assert.throws(() => runtime.restoreMember(host.memberId), /成员不存在/);
	assert.doesNotMatch(readFileSync(join(runtime.memberFolders.directory, 'INDEX.md'), 'utf8'), /已删除的成员/);

	const again = addAi(runtime, '沈安');
	assert.notEqual(again.memberId, host.memberId);
	await runtime.close();
});

test('通过接口改成员文件：始终可用的工具自动清理，文件和成员一起更新', async t => {
	const runtime = testRuntime(t);
	runtime.members.createHuman('张三');
	const host = addAi(runtime, '沈安', { description: '主持人' });
	const updated = runtime.memberFolders.update(host.memberId, { definition: { description: '主持人', tools: ['send_message', 'search_history'] } });
	assert.deepEqual(updated.tools, []);
	assert.ok(runtime.tools.available(host.memberId).some(tool => tool.name === 'search_history'));
	assert.equal(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8'), '{\n  "description": "主持人",\n  "tools": []\n}\n');
	assert.throws(() => addAi(runtime, '张三'), /已被使用/);
	assert.equal(existsSync(join(runtime.memberFolders.directory, '张三')), false);
	await runtime.close();
});

test('过期的裸工具自动从配置里清理，命名的自定义工具缺失只保留警告', async t => {
	const runtime = testRuntime(t);
	const folders = runtime.memberFolders;
	const member = folders.create('宁安', { definition: { description: '文档规范守卫', tools: ['shell', 'read_pdf', 'send_message', 'custom:missing'] } });
	assert.deepEqual(member.tools, ['shell', 'custom:missing']);
	assert.deepEqual(JSON.parse(readFileSync(join(folders.directory, '宁安', 'member.json'), 'utf8')), {
		description: '文档规范守卫', tools: ['shell', 'custom:missing'],
	});
	const state = folders.snapshot().folders.find(item => item.name === '宁安')!;
	assert.equal(state.status, 'warning');
	assert.deepEqual(state.issues, ['自定义工具「missing」不存在，无法使用其工具']);

	// 全是过期工具时留下空数组：成员仍然是「只使用列出的工具」，不会退回新成员的默认工具。
	const empty = folders.create('顾宁', { definition: { tools: ['read_pdf'] } });
	assert.deepEqual(empty.tools, []);
	assert.deepEqual(JSON.parse(readFileSync(join(folders.directory, '顾宁', 'member.json'), 'utf8')), { tools: [] });
	assert.equal(folders.snapshot().folders.find(item => item.name === '顾宁')!.status, 'ok');
	await runtime.close();
});

test('思考强度和模型分开写，用默认模型也能设；只认固定的几档', async t => {
	const runtime = testRuntime(t);
	const member = runtime.memberFolders.create('沈安', { definition: { reasoning: 'low' } });
	assert.equal(member.reasoningEffort, 'low');
	assert.equal(member.model, null);
	assert.deepEqual(JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')), { reasoning: 'low' });
	assert.throws(() => runtime.memberFolders.update(member.memberId, { definition: { reasoning: 'minimal' } }), /reasoning 只能是/);
	assert.throws(() => runtime.memberFolders.update(member.memberId, { definition: { reasoning: 'none' } }), /reasoning 只能是/);
	// 压缩模型同样只认这 5 档。
	assert.throws(() => runtime.memberFolders.update(member.memberId, { definition: { compactionModel: { mode: 'custom', provider: 'p', model: 'm', reasoning: 'none' } } }), /compactionModel.reasoning 只能是/);
});

test('时间感知：member.json 没写时开着，写 false 关掉并写回文件；只认 true 和 false；真人总是开着', async t => {
	const runtime = testRuntime(t);
	const member = addAi(runtime, '沈安');
	assert.equal(member.timeAwareness, true);
	assert.equal(runtime.memberFolders.update(member.memberId, { definition: { timeAwareness: false } }).timeAwareness, false);
	assert.deepEqual(JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')), { timeAwareness: false });
	assert.throws(() => runtime.memberFolders.update(member.memberId, { definition: { timeAwareness: 'off' as never } }), /timeAwareness 必须是 true 或 false/);
	assert.equal(runtime.members.get(member.memberId)!.timeAwareness, false);
	assert.equal(runtime.members.createHuman('张三').timeAwareness, true);
	await runtime.close();
});

test('未知配置警告只列字段路径，已知设置生效，已有未知值写回保留', async t => {
	const runtime = testRuntime(t);
	const member = addAi(runtime, '沈安');
	const path = join(runtime.memberFolders.directory, member.name, 'member.json');
	writeFileSync(path, JSON.stringify({ autonomy: true, myNotes: { secret: 'hidden' }, model: { provider: 'test', name: 'fake', displayHint: ['local'] } }));
	runtime.memberFolders.sync();
	const folder = runtime.memberFolders.snapshot().folders.find(folder => folder.memberId === member.memberId)!;
	assert.equal(folder.status, 'warning');
	assert.deepEqual(folder.issues.filter(issue => issue.startsWith('已忽略')), ['已忽略未知字段 autonomy', '已忽略未知字段 myNotes', '已忽略未知字段 model.displayHint']);
	assert.deepEqual(runtime.members.requireAi(member.memberId).model, { provider: 'test', model: 'fake' });
	assert.equal('autonomy' in runtime.members.requireAi(member.memberId), false);
	runtime.memberFolders.update(member.memberId, { definition: { description: '新备注', model: { provider: 'test', name: 'fake' } } });
	assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { description: '新备注', model: { provider: 'test', name: 'fake', displayHint: ['local'] }, autonomy: true, myNotes: { secret: 'hidden' } });
	runtime.memberFolders.update(member.memberId, { definition: { tools: [] } });
	assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { tools: [], autonomy: true, myNotes: { secret: 'hidden' } });
	assert.equal(runtime.tools.available(member.memberId).some(tool => tool.name === 'sub_members'), false);
	const effective = runtime.members.requireAi(member.memberId);
	writeFileSync(path, JSON.stringify({ tools: [], autonomy: false }));
	runtime.memberFolders.sync();
	assert.deepEqual(runtime.members.requireAi(member.memberId), effective);
	runtime.memberFolders.update(member.memberId, { definition: { tools: [], description: '再次保存' } });
	assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { tools: [], description: '再次保存', autonomy: false });
	await runtime.close();
});

test('固定默认设置涵盖软删除成员并保留未知配置，固定失败时默认设置不变', async t => {
	const directory = temporaryDirectory(t);
	const runtime = testRuntime(t, { toolDefaultsPath: join(directory, 'tools.json'), skillDefaultsPath: join(directory, 'skills.json') });
	t.after(() => runtime.close());
	const active = addAi(runtime, '明月');
	const deleted = addAi(runtime, '浮云');
	const config = (name: string) => join(runtime.memberFolders.directory, name, 'member.json');
	writeFileSync(config(deleted.name), JSON.stringify({ autonomy: false, userData: [null, 2] }));
	runtime.memberFolders.sync();
	runtime.memberFolders.remove(deleted.memberId);
	writeFileSync(config(active.name), '{');
	assert.throws(() => runtime.setToolDefault('sub_members', { enabled: true }), /无法固定/);
	assert.equal(runtime.tools.list().find(tool => tool.name === 'sub_members')!.enabled, false);
	writeFileSync(config(active.name), '{}');
	runtime.setToolDefault('sub_members', { enabled: true });
	runtime.setSkillDefault('manage-members', true);
	const restored = runtime.restoreMember(deleted.memberId);
	for (const member of [active, restored]) {
		assert.equal(runtime.tools.available(member.memberId).some(tool => tool.name === 'sub_members'), false);
		assert.deepEqual(runtime.members.requireAi(member.memberId).skills, []);
	}
	const stored = JSON.parse(readFileSync(config(deleted.name), 'utf8'));
	assert.equal(stored.autonomy, false);
	assert.deepEqual(stored.userData, [null, 2]);
	assert.equal(runtime.tools.list().find(tool => tool.name === 'sub_members')!.enabled, true);
});

test('缓存过期前整理：member.json 没写时是默认设置；只改这一项写回文件，其他字段原样保留；写错时不改', async t => {
	const runtime = testRuntime(t);
	const member = addAi(runtime, '沈安', { description: '主持人', maxTerminals: 5 });
	const file = () => JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8'));
	assert.deepEqual(member.idleCompaction, { enabled: false, tokens: 200_000, idleMinutes: 25 });
	assert.deepEqual(runtime.members.createHuman('张三').idleCompaction, { enabled: false, tokens: 200_000, idleMinutes: 25 });

	// tokens、idleMinutes 可以不写，不写时用默认值。
	const minimal = runtime.memberFolders.setIdleCompaction(member.memberId, { enabled: true });
	assert.deepEqual(minimal.idleCompaction, { enabled: true, tokens: 200_000, idleMinutes: 25 });
	assert.deepEqual(file(), { description: '主持人', maxTerminals: 5, idleCompaction: { enabled: true, tokens: 200_000, idleMinutes: 25 } });

	runtime.memberFolders.setIdleCompaction(member.memberId, { enabled: true, tokens: 350_000, idleMinutes: 30 });
	assert.deepEqual(runtime.members.get(member.memberId)!.idleCompaction, { enabled: true, tokens: 350_000, idleMinutes: 30 });
	// 已明确写入的旧值保留，不随默认值改动。
	runtime.memberFolders.setIdleCompaction(member.memberId, { enabled: true, tokens: 200_000, idleMinutes: 55 });
	assert.deepEqual(runtime.members.get(member.memberId)!.idleCompaction, { enabled: true, tokens: 200_000, idleMinutes: 55 });
	assert.deepEqual(file(), { description: '主持人', maxTerminals: 5, idleCompaction: { enabled: true, tokens: 200_000, idleMinutes: 55 } });
	// 关掉、阈值和空闲时间都改回默认值：不写进文件。
	runtime.memberFolders.setIdleCompaction(member.memberId, { enabled: false, tokens: 200_000, idleMinutes: 25 });
	assert.deepEqual(file(), { description: '主持人', maxTerminals: 5 });
	assert.deepEqual(runtime.members.get(member.memberId)!.idleCompaction, { enabled: false, tokens: 200_000, idleMinutes: 25 });

	// 写错：什么都不改。
	for (const [value, problem] of [
		[true, /idleCompaction 必须是对象/],
		[{ enabled: 'yes' }, /idleCompaction.enabled 必须是 true 或 false/],
		[{ enabled: true, tokens: 79_999 }, /idleCompaction.tokens 必须是 80000 到 1000000 的整数/],
		[{ enabled: true, tokens: 1_000_001 }, /idleCompaction.tokens 必须是 80000 到 1000000 的整数/],
		[{ enabled: true, tokens: 80_000.5 }, /idleCompaction.tokens/],
		[{ enabled: true, idleMinutes: 2 }, /idleCompaction.idleMinutes 必须是 3 到 1440 的整数/],
		[{ enabled: true, idleMinutes: 1441 }, /idleCompaction.idleMinutes 必须是 3 到 1440 的整数/],
		[{ enabled: true, idleMinutes: 30.5 }, /idleCompaction.idleMinutes/],
		[{ enabled: true, idleMinutes: '30' }, /idleCompaction.idleMinutes/],
		[{ enabled: true, when: 30 }, /idleCompaction 中无法识别的字段：when/],
	] as const) {
		assert.throws(() => runtime.memberFolders.setIdleCompaction(member.memberId, value), problem);
	}
	assert.deepEqual(file(), { description: '主持人', maxTerminals: 5 });
	assert.equal(runtime.memberFolders.snapshot().folders.find(folder => folder.name === '沈安')!.status, 'ok');
	// 真人的没有成员文件，不能设。
	assert.throws(() => runtime.memberFolders.setIdleCompaction(runtime.members.findByName('张三')!.memberId, { enabled: true }), /不是 AI 成员/);

	// member.json 缺失时报错、不改：不能写回去一份只剩这一项的配置，成员的其他设置就丢了。
	rmSync(join(runtime.memberFolders.directory, '沈安', 'member.json'));
	assert.throws(() => runtime.memberFolders.setIdleCompaction(member.memberId, { enabled: true }), /成员文件夹「沈安」缺少 member.json/);
	assert.deepEqual([runtime.members.get(member.memberId)!.description, runtime.members.get(member.memberId)!.maxTerminals], ['主持人', 5]);
	// 文件本身写错时也报错、不改。
	writeFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), '{ "description": 1 }');
	assert.throws(() => runtime.memberFolders.setIdleCompaction(member.memberId, { enabled: true }), /成员配置有误，请先在成员设置中修正/);
	assert.equal(runtime.members.get(member.memberId)!.description, '主持人');
	await runtime.close();
});

test('member.json 可以写工作目录：绝对路径生效；省略保持现有设置，null 恢复默认', async t => {
	const runtime = testRuntime(t);
	const directory = join(runtime.members.workspacesDirectory, 'project');
	mkdirSync(directory, { recursive: true });
	const member = runtime.memberFolders.create('沈安', { definition: { workingDirectory: directory } });
	try {
		assert.equal(member.workingDirectory, directory);
		assert.equal(JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')).workingDirectory, directory);

		// 改别的字段时不写工作目录，数据库里的现有设置保留。
		assert.equal(runtime.memberFolders.update(member.memberId, { definition: { description: '审查' } }).workingDirectory, directory);
		assert.equal(runtime.members.require(member.memberId).workingDirectory, directory);

		// 网页/API 的设置写回文件；null 显式恢复默认目录。
		assert.equal(runtime.memberFolders.setWorkingDirectory(member.memberId, directory).workingDirectory, directory);
		assert.equal(JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')).workingDirectory, directory);
		assert.equal(runtime.memberFolders.setWorkingDirectory(member.memberId, null).workingDirectory, null);
		assert.equal(JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')).workingDirectory, null);

		assert.throws(() => runtime.memberFolders.setWorkingDirectory(member.memberId, 'relative'), /绝对路径/);
		if (process.platform === 'win32') {
			for (const wrong of ['/project', '\\\\server\\share\\project', '//server/share/project', '\\\\?\\C:\\project', '\\\\.\\pipe\\project']) {
				assert.throws(() => runtime.memberFolders.setWorkingDirectory(member.memberId, wrong), /绝对路径/, wrong);
			}
		}
	} finally {
		await runtime.close();
	}
});

test('改工作目录时 member.json 缺失或本身有错会直接报错，不悄悄改数据库', async t => {
	const runtime = testRuntime(t);
	const member = runtime.memberFolders.create('沈安', { definition: {} });
	const file = join(runtime.memberFolders.directory, '沈安', 'member.json');
	const directory = join(runtime.members.workspacesDirectory, 'project');
	mkdirSync(directory, { recursive: true });
	const saved = readFileSync(file, 'utf8');
	try {
		rmSync(file);
		assert.throws(() => runtime.memberFolders.setWorkingDirectory(member.memberId, directory), /缺少 member\.json/);
		writeFileSync(file, '{"tools":1}');
		assert.throws(() => runtime.memberFolders.setWorkingDirectory(member.memberId, directory), /成员配置有误/);
	} finally {
		writeFileSync(file, saved);
		await runtime.close();
	}
});

test('AI 成员有默认工作目录（不管用没用），真人没有；成员文件夹快照带上默认目录所在的目录', async t => {
	const runtime = testRuntime(t);
	const ai = addAi(runtime, '沈安');
	const human = runtime.members.createHuman('张三');
	assert.equal(ai.defaultWorkingDirectory, join(runtime.members.workspacesDirectory, ai.memberId));
	assert.equal(human.defaultWorkingDirectory, null);
	assert.equal(runtime.memberFolders.snapshot().workspacesDirectory, runtime.members.workspacesDirectory);
	// 只是算出路径，第一次用到时才创建。
	assert.equal(existsSync(ai.defaultWorkingDirectory!), false);
	await runtime.close();
});

test('指定的工作目录不存在、不是文件夹时成员数据写明原因，每次取都重新检查；默认目录不检查', async t => {
	const runtime = testRuntime(t);
	const ai = addAi(runtime, '沈安');
	assert.equal(ai.workingDirectoryProblem, null);
	const directory = join(runtime.members.workspacesDirectory, '..', 'project');
	mkdirSync(directory, { recursive: true });
	assert.equal(runtime.memberFolders.setWorkingDirectory(ai.memberId, directory).workingDirectoryProblem, null);
	rmSync(directory, { recursive: true });
	assert.equal(runtime.members.require(ai.memberId).workingDirectoryProblem, '目录不存在');
	writeFileSync(directory, '');
	assert.equal(runtime.members.require(ai.memberId).workingDirectoryProblem, '不是文件夹');
	await runtime.close();
});

test('成员压缩模型：快捷切换、修改空闲整理和重读保留选择，失效的引用只警告', async t => {
	const rt = testRuntime(t);
	t.after(() => rt.close());
	const compactionModel = { mode: 'custom', provider: 'p', model: 'cheap', reasoning: 'medium' } as const;
	const { memberId } = addAi(rt, '李林', { compactionModel });
	const folders = rt.memberFolders;
	assert.ok(folders.snapshot().folders.some(f => f.issues.some(problem => problem.includes('压缩模型不可用'))));
	assert.deepEqual(folders.setModel(memberId, null, 'high').compactionModel, compactionModel);
	assert.deepEqual(folders.setIdleCompaction(memberId, { enabled: true }).compactionModel, compactionModel);
	folders.sync();
	assert.deepEqual(rt.members.requireAi(memberId).compactionModel, compactionModel);
	for (const value of [{ mode: 'other' }, { mode: 'custom' }, { ...compactionModel, mode: 'global' }, { ...compactionModel, reasoning: 'bad' }]) {
		assert.throws(() => folders.update(memberId, { definition: { compactionModel: value as typeof compactionModel } }), /compactionModel/);
	}
	assert.deepEqual(folders.update(memberId, { definition: { compactionModel: { mode: 'global' } } }).compactionModel, { mode: 'global' });
	assert.equal(folders.update(memberId, { definition: {} }).compactionModel, undefined);
});

test('更新模型引用警告时保留其他警告和成员文件，模型恢复后自动清除', async t => {
	const rt = testRuntime(t);
	t.after(() => rt.close());
	const compactionModel = { mode: 'custom', provider: 'p', model: 'b' } as const;
	const { memberId } = addAi(rt, '售前', { compactionModel, skills: ['missing'] });
	const folders = rt.memberFolders;
	const path = join(folders.directory, '售前', 'member.json');
	const before = readFileSync(path, 'utf8');
	const issues = () => folders.snapshot().folders.find(item => item.memberId === memberId)!.issues;
	const problem = t.mock.method(rt.models, 'problem', () => undefined);
	folders.refreshCompactionWarnings();
	assert.deepEqual(issues(), ['技能「missing」不存在，无法读取']);
	problem.mock.mockImplementation(() => '供应商不存在');
	folders.refreshCompactionWarnings();
	assert.deepEqual(issues(), ['技能「missing」不存在，无法读取', '压缩模型不可用：供应商不存在']);
	assert.deepEqual(rt.members.requireAi(memberId).compactionModel, compactionModel);
	assert.equal(readFileSync(path, 'utf8'), before);
});

test('只切快速模式不覆盖成员配置；缺少 member.json 时拒绝保存，不重建文件', t => {
	const runtime = testRuntime(t);
	t.after(() => runtime.close());
	const folders = runtime.memberFolders;
	const before = addAi(runtime, '沈安', { description: '保留原备注', model: { provider: 'fixture', name: 'missing' }, reasoning: 'high', compactionModel: { mode: 'global' }, tools: ['shell'], skills: [] });
	const file = join(folders.directory, before.name, 'member.json');
	const enabled = folders.setModel(before.memberId, undefined, undefined, true);
	for (const key of ['description', 'model', 'reasoningEffort', 'compactionModel', 'tools', 'skills'] as const) assert.deepEqual(enabled[key], before[key]);
	assert.equal(enabled.fastMode, true);
	rmSync(file);
	assert.throws(() => folders.setModel(before.memberId, undefined, undefined, false), /缺少 member.json/);
	assert.equal(existsSync(file), false);
	assert.deepEqual(runtime.members.requireAi(before.memberId), enabled);
});
