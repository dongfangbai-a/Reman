/** 成员配置问题的下一步：只给能明确入口的几类提示，未知问题不猜。 */
export function issueHint(issue: string): string | undefined {
	if (issue.includes('自定义工具')) return '在成员设置的「工具」中取消启用，或到「设置 → 自定义工具」中创建或启用。';
	if (issue.includes('技能')) return '在成员设置的「技能」中取消，或到「设置 → 技能」中添加。';
	if (issue.includes('MCP 服务器')) return '在成员设置的「工具」中取消，或到「设置 → MCP」中添加服务器。';
	if (issue.includes('压缩模型不可用')) return '在成员设置的「压缩模型」中重新选择，或到「设置 → 模型」中检查配置。';
	if (issue.includes('模型不可用')) return '在成员设置的「模型」中重新选择，或到「设置 → 模型」中检查配置。';
	if (issue.includes('member.json') && issue.includes('JSON')) return '直接修改成员文件夹中的 member.json，或在成员设置中修正后保存。';
	if (issue.includes('与已删除的成员同名') || issue.includes('名字已被真人')) return '请更换成员名和成员文件夹名。';
	if (issue.includes('仅大小写不同')) return '请合并或重命名其中一个成员文件夹。';
	if (issue.includes('私聊名单') || issue.includes('群聊名单')) return '在成员设置的私聊或群聊名单中移除对应名字。';
	if (issue.includes('成员名')) return '请按成员名规则重命名成员文件夹。';
	return undefined;
}
