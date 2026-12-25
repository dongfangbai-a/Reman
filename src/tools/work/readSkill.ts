import { invalid } from '../../common/errors.ts';
import type { Members } from '../../members/members.ts';
import type { Skills } from '../../skills/skills.ts';
import type { ITool, IToolListing } from '../tools.ts';

const readSkillDescription = 'Read the complete content of a skill configured for you. A skill is a detailed method for a kind of task: when what you need to do matches the description of one of the skills below, read that skill first and then follow it.';

/** 工具说明里每个技能的说明最多列多少字。 */
const LISTED_DESCRIPTION_CHARS = 160;

/** 技能列表和变动说明里写的技能说明。 */
export function listedDescription(description: string): string {
	return description.replace(/\s+/g, ' ').slice(0, LISTED_DESCRIPTION_CHARS) || '(no description)';
}

/**
 * 读成员配置的技能，总是提供；能读哪些技能由成员文件的 skills 决定。工具说明列出配置的技能，没有时写「none yet」。
 * 工具列表是快照（见 runs/snapshots.ts），技能的配置变了不改说明，在时间线里追加变动说明。
 */
export function createReadSkillTool(members: Members, skills: Skills): ITool {
	const listing = (memberId: string) => {
		const names = members.get(memberId)?.skills ?? [];
		const all = skills.snapshot().skills;
		return names.flatMap(name => all.filter(skill => skill.name === name)).map(skill => [skill.name, listedDescription(skill.description)] as const);
	};
	return {
		name: 'read_skill',
		label: '读取技能',
		description: 'Read the full content of a skill configured for you. A skill is a detailed method for a kind of task; read it before doing that task.',
		parameters: {
			type: 'object',
			properties: { name: { type: 'string', description: 'Skill name; use the name listed in the tool description' } },
			required: ['name'],
			additionalProperties: false,
		},
		describeListing: describeSkills,
		describe: memberId => describeSkills({ skills: listing(memberId) }),
		execute(context, args) {
			const name = args['name'];
			if (typeof name !== 'string' || !name.trim()) throw invalid('name must not be empty');
			const member = members.require(context.memberId);
			if (!member.skills.includes(name.trim())) {
				throw invalid(`No skill named ${name} is configured for you${member.skills.length ? `. Skills configured for you: ${member.skills.join(', ')}` : ''}`);
			}
			const skill = skills.get(name.trim());
			if (!skill) {
				const issue = skills.snapshot().issues.find(item => item.name === name.trim());
				throw invalid(issue ? `Reading skill ${name} failed: ${issue.message}. Tell the user to check the skill folder` : `Skill ${name} does not exist; it may have been deleted`);
			}
			return `Skill directory: ${skill.directory}\n\n${skill.content}`;
		},
	};
}

function describeSkills({ skills }: Pick<IToolListing, 'skills'>): string {
	return [readSkillDescription, '', ...(skills.length
		? ['Skills configured for you:', ...skills.map(([name, description]) => `- ${name}: ${description}`)]
		: ['Skills configured for you: none yet'])].join('\n');
}
