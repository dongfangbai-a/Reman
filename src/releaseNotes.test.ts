import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReleaseNotes, compareVersionTags, defaultReleaseNotes, extractUpdateNotes, previousReleaseTag, versionFromTag } from './releaseNotes.ts';

test('更新说明：取 PR 正文里「## 更新说明」一节，去掉注释和后面的其他节', () => {
	const body = [
		'## 更新说明',
		'',
		'<!-- 用用户能看懂的话写这一版改了什么 -->',
		'- 用量页增加今天和 24 小时两个时间范围',
		'- 修复某个问题',
		'',
		'## 改了什么',
		'',
		'一些实现细节',
	].join('\r\n');
	assert.equal(extractUpdateNotes('随便的标题', body), '- 用量页增加今天和 24 小时两个时间范围\n- 修复某个问题');
});

test('更新说明：没有这一节时退回 PR 标题，纯内部改动不放进更新说明', () => {
	assert.equal(extractUpdateNotes('修复登录过期后不跳转', ''), '- 修复登录过期后不跳转');
	assert.equal(extractUpdateNotes('重构测试辅助函数', null), '- 重构测试辅助函数');
	assert.equal(extractUpdateNotes('标题', '## 更新说明\n\n无用户可见变化。\n\n## 为什么\n\n原因'), null);
	assert.equal(extractUpdateNotes('标题', '## 更新说明\n<!-- 提示 -->\n\n## 为什么\n\n原因'), '- 标题');
	assert.equal(extractUpdateNotes('   ', '没有这一节'), null);
});

test('更新说明：围栏代码块里的「## …」不当成下一节，列表写法的占位也跳过', () => {
	const body = [
		'## 更新说明',
		'- 配置文件新增一个选项，示例：',
		'```md',
		'## 不是标题',
		'- 示例',
		'```',
		'- 后面还有一条',
		'## 检查',
		'一些检查',
	].join('\n');
	assert.equal(extractUpdateNotes('标题', body), '- 配置文件新增一个选项，示例：\n```md\n## 不是标题\n- 示例\n```\n- 后面还有一条');
	assert.equal(extractUpdateNotes('标题', '## 更新说明\n\n- 无用户可见变化。\n\n## 为什么\n\n原因'), null);
	assert.equal(extractUpdateNotes('标题', '## 更新说明\n\n* 无用户可见变化\n'), null);
});

test('更新说明：多个 PR 的说明空一行拼起来，去掉空的和没有内容的', () => {
	assert.equal(buildReleaseNotes(['- a\n- b', null, '  ', '- c']), '- a\n- b\n\n- c');
	assert.equal(buildReleaseNotes([null, undefined, '']), '');
});

test('发版 tag：取版本号、比较大小、找上一个发布 tag', () => {
	assert.equal(versionFromTag('v0.1.12'), '0.1.12');
	assert.equal(defaultReleaseNotes('0.1.12'), 'Reman 0.1.12');
	assert.equal(compareVersionTags('v0.1.9', 'v0.1.10'), -1);
	assert.equal(compareVersionTags('v0.2.0', 'v0.1.10'), 1);
	assert.equal(compareVersionTags('v0.1.12', 'v0.1.12'), 0);
	assert.equal(compareVersionTags('latest', 'v0.1.12'), null);
	assert.equal(previousReleaseTag(['v0.1.12', 'v0.1.11', 'v0.1.10'], 'v0.1.12'), 'v0.1.11');
	assert.equal(previousReleaseTag(['v0.1.12', 'v0.1.11', 'v0.1.10'], 'v0.1.10'), undefined);
	assert.equal(previousReleaseTag(['v0.1.12', 'v0.1.11', 'v0.1.9'], 'v0.1.12'), 'v0.1.11');
	assert.equal(previousReleaseTag(['v0.1.12', 'nightly', 'v0.1.9'], 'v0.1.12'), 'v0.1.9');
	assert.equal(previousReleaseTag(['v0.1.1'], 'v0.1.1'), undefined);
	assert.equal(previousReleaseTag([], 'v0.1.1'), undefined);
});
