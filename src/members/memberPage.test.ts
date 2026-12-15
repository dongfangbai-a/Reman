import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { addAi, chinesePrompts, temporaryDirectory, testModels, testRuntime } from '../testing.ts';

test('一个成员只在一个分组里：移动就是从原来的分组里去掉，放进新的分组', t => {
	const runtime = testRuntime(t);
	t.after(() => void runtime.close());
	const human = runtime.members.createHuman('张三');
	const first = addAi(runtime, '沈安');
	const second = addAi(runtime, '顾言');
	const page = runtime.memberPage;
	const a = page.createSection('项目A');
	const b = page.createSection('项目B');
	const names = () => page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`);

	assert.deepEqual(page.moveMember(first.memberId, a.sectionId).map(section => section.name), ['项目A', '项目B']);
	assert.deepEqual(names(), ['项目A:' + first.memberId, '项目B:']);

	// 移到另一个分组：原来的分组里没有它了。
	page.moveMember(first.memberId, b.sectionId);
	assert.deepEqual(names(), ['项目A:', `项目B:${first.memberId}`]);

	// 移出全部分组。
	page.moveMember(first.memberId, null);
	assert.deepEqual(names(), ['项目A:', '项目B:']);

	// 新建时直接带成员：成员原来在别的分组里时，建好就在新分组里，原来的分组里不再有它。
	page.moveMember(second.memberId, a.sectionId);
	assert.deepEqual(names(), [`项目A:${second.memberId}`, '项目B:']);
	page.createSection('项目C', second.memberId);
	assert.deepEqual(names(), ['项目A:', '项目B:', `项目C:${second.memberId}`]);

	// 整个替换分组成员：列出的成员移进来，从别的分组里去掉；没列出的移出这个分组。
	page.updateSection(a.sectionId, { memberIds: [first.memberId, second.memberId, human.memberId] });
	assert.deepEqual(names(), [`项目A:${first.memberId},${second.memberId},${human.memberId}`, '项目B:', '项目C:']);
	page.updateSection(b.sectionId, { memberIds: [second.memberId] });
	assert.deepEqual(names(), [`项目A:${first.memberId},${human.memberId}`, `项目B:${second.memberId}`, '项目C:']);

	// 成员不存在、分组不存在都报错，什么都不改。
	assert.throws(() => page.moveMember('M_NOPE', a.sectionId), /成员不存在/);
	assert.throws(() => page.moveMember(first.memberId, 'L_NOPE'), /分组不存在/);
	assert.throws(() => page.createSection('项目D', 'M_NOPE'), /成员不存在/);
	assert.deepEqual(names(), [`项目A:${first.memberId},${human.memberId}`, `项目B:${second.memberId}`, '项目C:']);
});

test('移动到已经在的分组、从本来就没有分组的地方移出：什么都不改，也不发事件', t => {
	const runtime = testRuntime(t);
	t.after(() => void runtime.close());
	const ai = addAi(runtime, '沈安');
	const page = runtime.memberPage;
	let changes = 0;
	runtime.events.subscribe(item => {
		if (item.event.type === 'memberSections.changed') changes++;
	});
	const a = page.createSection('项目A');
	changes = 0;

	page.moveMember(ai.memberId, a.sectionId);
	assert.equal(changes, 1);
	page.moveMember(ai.memberId, a.sectionId);
	assert.equal(changes, 1);
	page.moveMember(ai.memberId, null);
	assert.equal(changes, 2);
	page.moveMember(ai.memberId, null);
	assert.equal(changes, 2);
});

test('工作目录所在分组：按工作目录的路径命名，不存在时新建；同一个目录的成员进同一个分组', t => {
	const runtime = testRuntime(t);
	t.after(() => void runtime.close());
	const root = temporaryDirectory(t);
	const projectA = join(root, '项目A');
	const projectB = join(root, 'deep', 'nested', 'path', 'that', 'is', 'much', 'longer', 'than', 'twenty', 'chars', '项目B');
	const page = runtime.memberPage;
	const inA = addAi(runtime, '沈安', { workingDirectory: projectA });
	const alsoInA = addAi(runtime, '顾言', { workingDirectory: projectA });
	// 同一个目录的另一种写法：多了分隔符和 `.` 段。
	const oddInA = addAi(runtime, '江离', { workingDirectory: `${projectA}${sep}.` });
	const inB = addAi(runtime, '陆遥', { workingDirectory: projectB });
	const defaultDirectory = addAi(runtime, '许诺');
	const human = runtime.members.createHuman('张三');
	const other = page.createSection('其他');
	const inAIds = [inA.memberId, alsoInA.memberId, oddInA.memberId].join(',');

	page.moveMember(inA.memberId, other.sectionId);
	page.moveMemberToWorkdirSection(inA.memberId);
	assert.deepEqual(page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`其他:`, `${projectA}:${inA.memberId}`]);

	// 同一个目录的另一个成员：进同一个分组，不再新建。
	page.moveMemberToWorkdirSection(alsoInA.memberId);
	assert.deepEqual(page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`其他:`, `${projectA}:${inA.memberId},${alsoInA.memberId}`]);

	// 同一个目录的另一种写法：也是同一个分组。
	page.moveMemberToWorkdirSection(oddInA.memberId);
	assert.deepEqual(page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`其他:`, `${projectA}:${inAIds}`]);

	// 另一个目录：新建一个分组，排在最后；长路径不受 20 个字的限制。
	page.moveMemberToWorkdirSection(inB.memberId);
	assert.deepEqual(page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`其他:`, `${projectA}:${inAIds}`, `${projectB}:${inB.memberId}`]);

	// 已经在工作目录所在分组里：什么都不改。
	const before = page.sections();
	assert.deepEqual(page.moveMemberToWorkdirSection(inB.memberId), before);

	// 真人、用默认目录的 AI 成员没有指定工作目录：报错，什么都不改。
	assert.throws(() => page.moveMemberToWorkdirSection(human.memberId), /张三 没有指定工作目录/);
	assert.throws(() => page.moveMemberToWorkdirSection(defaultDirectory.memberId), /许诺 没有指定工作目录/);
	assert.throws(() => page.moveMemberToWorkdirSection('M_NOPE'), /成员不存在/);
	assert.deepEqual(page.sections(), before);

	// 之后改工作目录和已有的分组没有关系：成员留在原来的分组里。
	runtime.memberFolders.setWorkingDirectory(inA.memberId, projectB);
	assert.deepEqual(page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`其他:`, `${projectA}:${inAIds}`, `${projectB}:${inB.memberId}`]);
});

test('分组名：路径写法不同算同一个分组，路径名不受 20 个字的限制，自己起的名字仍然受限', t => {
	const runtime = testRuntime(t);
	t.after(() => void runtime.close());
	const root = temporaryDirectory(t);
	const project = join(root, '项目');
	const page = runtime.memberPage;
	const ai = addAi(runtime, '沈安', { workingDirectory: project });

	// 手动建一个末尾多了分隔符的同名分组：工作目录所在分组用已有的这个，不再新建。
	const existing = page.createSection(`${project}${sep}`);
	assert.equal(existing.name, project);
	page.moveMemberToWorkdirSection(ai.memberId);
	assert.deepEqual(page.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`${project}:${ai.memberId}`]);

	assert.throws(() => page.createSection(`${project}${sep}`), /已存在名为/);
	assert.throws(() => page.createSection(project.toUpperCase()), /已存在名为/);
	assert.throws(() => page.createSection('一'.repeat(21)), /分组名最多 20 个字/);
	assert.throws(() => page.createSection('  '), /分组名不能为空/);
	// 改名时同样：改成和别的分组相同的名字要报错；改成自己现在的名字的另一种写法可以，存下的还是归一后的名字。
	const other = page.createSection('别的分组');
	assert.equal(page.updateSection(existing.sectionId, { name: ` ${project} ` }).name, project);
	assert.equal(page.updateSection(existing.sectionId, { name: `${project}${sep}` }).name, project);
	assert.throws(() => page.updateSection(other.sectionId, { name: `${project}${sep}` }), /已存在名为/);
});

test('启动时清理：一个成员在多个分组里时只留最后写入的那个', async t => {
	// 自己管临时目录：先关掉还开着的运行时再删，文件监听收尾慢时重试几次，删不掉也不算用例失败。
	const directory = mkdtempSync(join(tmpdir(), 'reman-runtime-test-'));
	let last: Runtime | undefined;
	t.after(async () => {
		await last?.close();
		try {
			rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		} catch {
			// 留给系统清理。
		}
	});
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), {
		dataDirectory: directory, ...runtimeDirectories(chinesePrompts(directory)), portableGitDirectory: null, models: testModels(),
	});
	const first = open();
	const ai = addAi(first, '沈安');
	const human = first.members.createHuman('张三');
	const a = first.memberPage.createSection('项目A');
	const b = first.memberPage.createSection('项目B');
	const c = first.memberPage.createSection('项目C');
	// 绕过接口直接写库，造出「一个成员在多个分组里」的旧数据；rowid 大的算后写入的。
	first.db.run('INSERT INTO member_section_members (section_id, member_id) VALUES (?, ?)', a.sectionId, ai.memberId);
	first.db.run('INSERT INTO member_section_members (section_id, member_id) VALUES (?, ?)', b.sectionId, ai.memberId);
	first.db.run('INSERT INTO member_section_members (section_id, member_id) VALUES (?, ?)', c.sectionId, ai.memberId);
	first.db.run('INSERT INTO member_section_members (section_id, member_id) VALUES (?, ?)', a.sectionId, human.memberId);
	first.db.run('INSERT INTO member_section_members (section_id, member_id) VALUES (?, ?)', b.sectionId, human.memberId);
	await first.close();

	const second = open();
	assert.deepEqual(second.memberPage.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`项目A:`, `项目B:${human.memberId}`, `项目C:${ai.memberId}`]);
	// 没有旧数据要清理时什么都不删。
	await second.close();
	last = open();
	assert.deepEqual(last.memberPage.sections().map(section => `${section.name}:${section.memberIds.join(',')}`), [`项目A:`, `项目B:${human.memberId}`, `项目C:${ai.memberId}`]);
});
