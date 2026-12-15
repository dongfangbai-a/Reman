import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeOthers, closeSameKind, extensionOf, type ITabLike } from './closeMany.ts';

const terminal = (id: string): ITabLike => ({ kind: 'terminal', key: `terminal:${id}` });
const file = (path: string): ITabLike => ({ kind: 'file', key: `file:${path}`, path });
const context = (memberId: string): ITabLike => ({ kind: 'context', key: `context:${memberId}` });
const tasks = (memberId: string): ITabLike => ({ kind: 'tasks', key: `tasks:${memberId}` });
const git = (root: string): ITabLike => ({ kind: 'git', key: `git:${root}` });

test('扩展名：取最后一个点之后的小写；没有扩展名、点开头的名字不算', () => {
	assert.equal(extensionOf('E:\\work\\a.PNG'), 'png');
	assert.equal(extensionOf('/home/me/a.tar.gz'), 'gz');
	assert.equal(extensionOf('E:\\my.dir\\README'), undefined);
	assert.equal(extensionOf('E:\\work\\.gitignore'), undefined);
	assert.equal(extensionOf('E:\\work\\.env.local'), 'local');
	assert.equal(extensionOf('E:\\work\\a.'), undefined);
});

test('关闭其他（不含终端）：除了右键的这一个，终端都留着', () => {
	const tabs = [terminal('T_1'), file('E:\\a.md'), context('M_A'), tasks('M_A'), git('E:\\repo'), terminal('T_2')];
	assert.deepEqual(closeOthers(tabs, context('M_A')), ['file:E:\\a.md', 'tasks:M_A', 'git:E:\\repo']);
	// 右键终端：关掉的是别的终端以外的全部标签，自己也留着。
	assert.deepEqual(closeOthers(tabs, terminal('T_1')), ['file:E:\\a.md', 'context:M_A', 'tasks:M_A', 'git:E:\\repo']);
	// 只剩终端：没有可关的。
	assert.deepEqual(closeOthers([terminal('T_1'), terminal('T_2')], terminal('T_1')), []);
	assert.deepEqual(closeOthers([file('E:\\a.md')], file('E:\\a.md')), []);
});

test('关闭所有同类：同类有 2 个以上才有，包含右键的这一个', () => {
	const tabs = [context('M_A'), context('M_B'), context('M_C'), tasks('M_A'), tasks('M_B'), git('E:\\repo'), git('E:\\other'), terminal('T_1'), terminal('T_2')];
	assert.deepEqual(closeSameKind(tabs, context('M_B')), { label: '关闭所有上下文预览', keys: ['context:M_A', 'context:M_B', 'context:M_C'] });
	assert.deepEqual(closeSameKind(tabs, tasks('M_A')), { label: '关闭所有后台任务页', keys: ['tasks:M_A', 'tasks:M_B'] });
	// Git 是带空格的词：「关闭所有 Git」。
	assert.deepEqual(closeSameKind(tabs, git('E:\\repo')), { label: '关闭所有 Git', keys: ['git:E:\\repo', 'git:E:\\other'] });
	// 同类只有 1 个：和「关闭」一样，不出现。
	assert.equal(closeSameKind(tabs.filter(tab => tab.kind !== 'git'), git('E:\\repo')), undefined);
	// 终端没有这一项。
	assert.equal(closeSameKind(tabs, terminal('T_1')), undefined);
});

test('关闭所有同类：文件按扩展名算，不分大小写', () => {
	const tabs = [file('E:\\a.png'), file('E:\\b.PNG'), file('E:\\c.html'), file('E:\\d.HTML'), file('E:\\README'), file('E:\\LICENSE'), context('M_A')];
	assert.deepEqual(closeSameKind(tabs, file('E:\\a.png')), { label: '关闭所有 .png 文件', keys: ['file:E:\\a.png', 'file:E:\\b.PNG'] });
	assert.deepEqual(closeSameKind(tabs, file('E:\\d.HTML')), { label: '关闭所有 .html 文件', keys: ['file:E:\\c.html', 'file:E:\\d.HTML'] });
	// 没有扩展名：没有这一项。
	assert.equal(closeSameKind(tabs, file('E:\\README')), undefined);
	// 同扩展名只有 1 个：不出现。
	assert.equal(closeSameKind([file('E:\\a.md'), file('E:\\b.png')], file('E:\\a.md')), undefined);
});
