import { invalid } from '../../common/errors.ts';
import { promptText } from '../../prompts/index.ts';
import type { Members } from '../../members/members.ts';
import type { Skills } from '../../skills/skills.ts';
import type { ITool } from '../tools.ts';

/** 工具说明里每个技能的说明最多列多少字。 */
const LISTED_DESCRIPTION_CHARS = 160;

/** 技能列表和变动说明里写的技能说明。 */
export function listedDescription(description: string): string {
	return description.replace(/\s+/g, ' ').slice(0, LISTED_DESCRIPTION_CHARS) || promptText().tools.readSkill.emptyDescription;
}

/**
 * 读成员配置的技能，总是提供；能读哪些技能由成员文件的 skills 决定。工具说明列出配置的技能，没有时写「暂无」。
 * 工具列表是快照（见 runs/snapshots.ts），技能的配置变了不改说明，在时间线里追加变动说明。
 */
export function createReadSkillTool(members: Members, skills: Skills): ITool {
	const listing = (memberId: string) => {
		const names = members.get(memberId)?.skills ?? [];
		const all = skills.snapshot().skills;
		return names.flatMap(name => all.filter(skill => skill.name === name)).map(skill => `- ${skill.name}：${listedDescription(skill.description)}`);
	};
	return {
		name: 'read_skill',
		label: '读取技能',
		description: promptText().tools.readSkill.description,
		parameters: {
			type: 'object',
			properties: { name: { type: 'string', description: promptText().tools.readSkill.name } },
			required: ['name'],
			additionalProperties: false,
		},
		describe(memberId) {
			const lines = listing(memberId);
			return [
				promptText().tools.readSkill.header,
				'',
				...lines.length > 0 ? [promptText().tools.readSkill.listHead, ...lines] : [promptText().tools.readSkill.listHead + promptText().tools.readSkill.listNone],
			].join('\n');
		},
		execute(context, args) {
			const name = args['name'];
			if (typeof name !== 'string' || !name.trim()) throw invalid(promptText().tools.readSkill.errorName);
			const member = members.require(context.memberId);
			if (!member.skills.includes(name.trim())) {
				throw invalid(promptText().tools.readSkill.errorNotConfigured(name, member.skills.length > 0 ? member.skills.join(promptText().directory.listSeparator) : ''));
			}
			const skill = skills.get(name.trim());
			if (!skill) {
				const issue = skills.snapshot().issues.find(item => item.name === name.trim());
				throw invalid(issue ? promptText().tools.readSkill.errorReadFailed(name, issue.message) : promptText().tools.readSkill.errorMissing(name));
			}
			return promptText().tools.readSkill.content(skill.directory, skill.content);
		},
	};
}
