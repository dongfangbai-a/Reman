import { DEFAULT_IDLE_COMPACTION, type IIdleCompaction } from '../../../src/members/idleCompaction.ts';
import { DEFAULT_MAX_TERMINALS } from '../../../src/terminals/limits.ts';
import type { IMember, IMemberDefinition, IToolInfo, MemberRuleMode, ToolPolicy } from '../api/types.ts';

/** AI 成员表单的内容。model 是「供应商\n模型」，空表示默认模型；reasoning 空表示跟随默认思考强度。 */
export interface IAiForm {
	readonly name: string;
	readonly description: string;
	readonly model: string;
	readonly reasoning: string;
	/** 从对话页切换，编辑其他成员配置时保留。 */
	readonly fastMode: boolean;
	readonly compactionMode: 'conversation' | 'global' | 'custom';
	readonly compactionModel: string;
	readonly compactionReasoning: string;
	readonly prompt: string;
	/** 可设置的工具：有没有、审批方式。工具列表加载前为空。 */
	readonly tools: Readonly<Record<string, { readonly enabled: boolean; readonly policy: ToolPolicy }>>;
	readonly skills: readonly string[];
	readonly dmMode: MemberRuleMode;
	readonly dmMemberIds: readonly string[];
	/** 哪些 AI 成员能把它拉进群聊，默认都能。 */
	readonly groupMode: MemberRuleMode;
	readonly groupMemberIds: readonly string[];
	/** 时间感知：收到的内容带不带收到时的时间，默认带。 */
	readonly timeAwareness: boolean;
	/** 自主协作：提示词里告不告诉成员用户已授权它自主创建成员/群聊，默认关。 */
	/** 最多同时保留几个自己建的终端，默认 3。 */
	readonly maxTerminals: number;
	/** 缓存过期前整理的设置：不在这里改（在时间线顶部改），保存时原样带回去，免得被整个替换掉。 */
	readonly idleCompaction: IIdleCompaction;
	/** 用指定的工作目录；false 时用运行时分配的默认目录，workingDirectory 不保存。 */
	readonly customDirectory: boolean;
	readonly workingDirectory: string;
}

export const EMPTY_FORM: IAiForm = {
	name: '', description: '', model: '', reasoning: '', fastMode: false, prompt: '', tools: {}, skills: [],
	compactionMode: 'conversation', compactionModel: '', compactionReasoning: '',
	dmMode: 'none', dmMemberIds: [], groupMode: 'all', groupMemberIds: [], timeAwareness: true, maxTerminals: DEFAULT_MAX_TERMINALS, idleCompaction: DEFAULT_IDLE_COMPACTION,
	customDirectory: false, workingDirectory: '',
};

/**
 * 新建 AI 成员的空白表单：给了 directory（从路径分组的菜单打开）时，工作目录选「指定目录」并填好它。
 */
export function newMemberForm(directory?: string): IAiForm {
	return directory ? { ...EMPTY_FORM, customDirectory: true, workingDirectory: directory } : EMPTY_FORM;
}

/**
 * 新建时用户填过内容没有：只有推荐的名字、预填的目录、默认的工具和技能都不算，改了任何一项就算。
 * 离开去设置页时据此决定要不要先确认放弃。tools、skills 是新建成员的默认工具和技能。
 */
export function newFormFilled(form: IAiForm, directory: string | undefined, tools: IAiForm['tools'], skills: readonly string[], suggestedName: string): boolean {
	const pristine = { ...newMemberForm(directory), tools, skills };
	return (form.name.trim() !== '' && form.name !== suggestedName) || !sameForm(form, pristine);
}

export function modelKey(provider: string, model: string): string {
	return `${provider}\n${model}`;
}

export function fromMember(member: IMember, tools: readonly IToolInfo[] | undefined): IAiForm {
	return {
		name: member.name,
		description: member.description,
		model: member.model ? modelKey(member.model.provider, member.model.model) : '',
		reasoning: member.reasoningEffort ?? '',
		fastMode: member.fastMode === true,
		compactionMode: member.compactionModel?.mode ?? 'conversation',
		compactionModel: member.compactionModel?.mode === 'custom' ? modelKey(member.compactionModel.provider, member.compactionModel.model) : '',
		compactionReasoning: member.compactionModel?.mode === 'custom' ? member.compactionModel.reasoning ?? '' : '',
		prompt: member.prompt,
		tools: tools ? { ...missingGroups(member, tools), ...toolsForm(tools) } : {},
		skills: member.skills,
		dmMode: member.directMessage.mode,
		dmMemberIds: member.directMessage.memberIds,
		groupMode: member.groupInvite.mode,
		groupMemberIds: member.groupInvite.memberIds,
		timeAwareness: member.timeAwareness,
		maxTerminals: member.maxTerminals,
		idleCompaction: member.idleCompaction,
		customDirectory: !!member.workingDirectory,
		workingDirectory: member.workingDirectory ?? '',
	};
}

/**
 * 以此成员为模板新建时的表单：配置照抄模板成员，名字留空（由推荐名字填）。
 * 工作目录：模板用的是运行时分配的默认目录（没指定，或指定的正是它自己的默认目录）时不复制，新成员用自己的默认目录；否则复制。
 */
export function templateForm(template: IMember, tools: readonly IToolInfo[] | undefined): IAiForm {
	const copyDirectory = template.workingDirectory !== null && !sameDirectory(template.workingDirectory, template.defaultWorkingDirectory ?? '');
	return { ...fromMember(template, tools), name: '', fastMode: false, customDirectory: copyDirectory, workingDirectory: copyDirectory ? template.workingDirectory ?? '' : '' };
}

/** 两个目录是不是同一个：Windows 路径不分大小写，分隔符和末尾斜杠可能不一样。 */
function sameDirectory(left: string, right: string): boolean {
	const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
	return normalize(left) === normalize(right);
}

/** 表单里可设置的工具。 */
export function toolsForm(tools: readonly IToolInfo[] | undefined): IAiForm['tools'] {
	return Object.fromEntries((tools ?? []).filter(tool => tool.configurable).map(tool => [tool.name, { enabled: tool.enabled, policy: tool.policy }]));
}

/** 文件里写了、但没有的 MCP 服务器和自定义工具：保留在表单里，保存时不丢。 */
function missingGroups(member: IMember, tools: readonly IToolInfo[]): IAiForm['tools'] {
	const names = (member.tools ?? []).filter(name => (name.startsWith('mcp:') || name.startsWith('custom:')) && !tools.some(tool => tool.name === name));
	return Object.fromEntries(names.map(name => [name, { enabled: true, policy: 'ask' as const }]));
}

/** 写进 member.json 的内容：只写和默认值不同的字段。私聊、群聊名单写成员名。 */
export function toDefinition(form: IAiForm, nameOf: (memberId: string) => string): IMemberDefinition {
	const definition: { -readonly [K in keyof IMemberDefinition]: IMemberDefinition[K] } = {};
	if (form.description.trim()) definition.description = form.description.trim();
	const workingDirectory = directoryValue(form);
	if (workingDirectory) definition.workingDirectory = workingDirectory;
	if (form.model) {
		const [provider, name] = form.model.split('\n') as [string, string];
		definition.model = { provider, name };
	}
	if (form.reasoning) definition.reasoning = form.reasoning;
	if (form.fastMode) definition.fastMode = true;
	if (form.compactionMode === 'global') definition.compactionModel = { mode: 'global' };
	if (form.compactionMode === 'custom') {
		const [provider, model] = form.compactionModel.split('\n');
		definition.compactionModel = {
			mode: 'custom', provider: provider ?? '', model: model ?? '',
			...(form.compactionReasoning ? { reasoning: form.compactionReasoning } : {}),
		};
	}
	if (form.dmMode === 'all') definition.directMessage = 'all';
	if (form.dmMode === 'allow') definition.directMessage = { allow: form.dmMemberIds.map(nameOf) };
	if (form.dmMode === 'deny') definition.directMessage = { deny: form.dmMemberIds.map(nameOf) };
	if (form.groupMode === 'none') definition.groupInvite = 'none';
	if (form.groupMode === 'allow') definition.groupInvite = { allow: form.groupMemberIds.map(nameOf) };
	if (form.groupMode === 'deny') definition.groupInvite = { deny: form.groupMemberIds.map(nameOf) };
	if (form.maxTerminals !== DEFAULT_MAX_TERMINALS) definition.maxTerminals = form.maxTerminals;
	if (!form.timeAwareness) definition.timeAwareness = false;
	// 和默认一样时运行时不会写进 member.json。
	definition.idleCompaction = form.idleCompaction;
	// 技能和启用的工具都写明，以后改新成员的默认设置不影响这个成员。工具列表还没取到时不写工具。
	definition.skills = [...form.skills].sort();
	const tools = Object.entries(form.tools);
	if (tools.length > 0) definition.tools = tools.filter(([, tool]) => tool.enabled).map(([name]) => name).sort();
	return definition;
}

/** 要保存的工作目录：指定的路径，或者 null 表示用默认目录。 */
export function directoryValue(form: IAiForm): string | null {
	return form.customDirectory ? form.workingDirectory.trim() : null;
}

/** 比较两份表单保存出来是否一样。 */
export function sameForm(left: IAiForm, right: IAiForm): boolean {
	const normalize = (form: IAiForm) => JSON.stringify({
		definition: toDefinition(form, id => id),
		prompt: form.prompt.trim(),
		policies: Object.entries(form.tools).map(([name, tool]) => [name, tool.policy]).sort(),
		workingDirectory: directoryValue(form),
	});
	return normalize(left) === normalize(right);
}

/** 思考强度，按从低到高的顺序。 */
export const REASONING_LABELS: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大' };

export const POLICY_LABELS: Record<ToolPolicy, string> = { ask: '每次审批', auto: '按规则判断', allow: '免审批' };

/** 删除、彻底删除 AI 成员前确认时的说明：成员列表的菜单和成员设置共用。 */
export const DELETE_DETAIL = '该成员创建的群聊将解散，定时将暂停。删除后可在成员页的「已删除」中恢复。';
export const DELETE_MANY_DETAIL = '这些成员创建的群聊将解散，定时将暂停。删除后可在成员页的「已删除」中恢复。';
export const PURGE_DETAIL = '时间线、运行记录、定时和浏览数据将被删除，且无法恢复。对话中的消息将保留。';

/** 私聊、拉进群聊的规则。 */
export const RULE_LABELS: Record<MemberRuleMode, string> = { none: '不允许', all: '全部允许', allow: '白名单', deny: '黑名单' };
export const RULE_TITLES: Record<MemberRuleMode, string> = {
	none: '不允许任何 AI 成员',
	all: '允许所有 AI 成员',
	allow: '白名单：只允许选中的 AI 成员',
	deny: '黑名单：选中的 AI 成员不允许，其他成员允许',
};
