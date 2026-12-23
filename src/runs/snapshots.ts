import { autonomyOn, autonomyOff } from './rules.ts';
import type { Groups } from '../groups/groups.ts';
import type { IMember, Members } from '../members/members.ts';
import type { Memories } from '../members/memory.ts';
import type { IFunctionTool } from '../models/client.ts';
import type { IModelRef } from '../models/config.ts';
import type { Sandbox } from '../sandbox/sandbox.ts';
import type { Skills } from '../skills/skills.ts';
import type { IChangeNotice } from '../timeline/timeline.ts';
import { SANDBOX_RULES } from '../tools/command/shell.ts';
import { toolSummary, type Tools } from '../tools/tools.ts';
import { listedDescription } from '../tools/work/readSkill.ts';
import type { Environment, IShellInfo } from './environment.ts';

const formatMemberLabel = (name: string, memberId: string, notes: readonly string[]) => `${name} (${memberId}, ${notes.join(', ')})`;

/*
通讯录只表示你有主动联系这些成员或群聊的权限，不是回复当前内容的收件人名单；不要把列出的成员当作当前回复的默认收件人。关注的群聊中，每次有新消息系统会主动唤醒你；未关注的群聊中，只有点名你的消息会唤醒你；其他消息会在你下次被唤醒时一并提供。
**/
const CONTACTS_INTRO = 'Contacts only indicate that you have permission to contact these members or group chats; they are not a recipient list for replying to the current content. Do not treat a listed member as the default recipient of the current reply. For a group chat you follow, every new message wakes you; for a group chat you do not follow, only messages that mention you wake you, and other messages are provided the next time you are woken.';

const formatGroupSummaryLine = (label: string, owner: string, watching: boolean) => `${label}, creator: ${owner}, ${watching ? 'followed' : 'not followed'}`;

const formatGroupJoined = (label: string, owner: string, watching: boolean, members: string) => `New group chat ${label}
- Creator: ${owner}
- Following: ${watching ? 'Yes' : 'No'}
- Members: ${members}`;

/** 变动说明给用户看的概括里，名字多时只写前几个。 */
const BRIEF_NAMES = 3;

interface IGroupState {
	readonly name: string;
	/** 「群名」(ID)。 */
	readonly label: string;
	/** 创建者的成员 ID。创建者不会变：不能退群，被删除时群跟着解散。 */
	readonly ownerId: string;
	readonly watching: boolean;
	/** 群成员 ID 到通讯录里的写法，按群里的顺序。 */
	readonly members: ReadonlyMap<string, string>;
}

/** 成员这时能用什么、在什么环境里。每次请求记下，下一次请求拿来比；通讯录也按它写。 */
interface IState {
	/** 工具名到用途（说明的第一句）。 */
	readonly tools: ReadonlyMap<string, string>;
	/** 能读的技能（配置了、并且存在）到说明。 */
	readonly skills: ReadonlyMap<string, string>;
	readonly sandbox: boolean;
	readonly shell: IShellInfo;
	readonly workingDirectory: string;
	/** 开没开时间感知。 */
	readonly timeAware: boolean;
	/** 开没开自主协作。 */
	readonly autonomy: boolean;
	/** 所在的群聊，按加入的顺序。 */
	readonly groups: ReadonlyMap<string, IGroupState>;
	/** 能私聊的成员 ID 到通讯录里的写法。 */
	readonly contacts: ReadonlyMap<string, string>;
}

export interface IContextSnapshot {
	/** 生成快照时成员用的模型；配置有误时是 undefined。 */
	readonly model: string | undefined;
	readonly tools: readonly IFunctionTool[];
	/** 运行规则里要不要提关注群聊：有没有 manage_group。 */
	readonly canWatch: boolean;
	/** 有没有 manage-members 技能（自主协作的提示词里要不要补「没有技能」的说明）。 */
	readonly canCreateMembers: boolean;
	/** 运行规则里要不要说时间：开没开时间感知。中途改了用变动说明告诉模型，不改规则，免得缓存从最前面断掉。 */
	readonly timeAware: boolean;
	/** 运行规则里要不要说自主协作：开没开自主协作。中途改了用变动说明告诉模型，不改规则，免得缓存从最前面断掉。 */
	readonly autonomy: boolean;
	/** 开头那条用户消息里的运行环境和通讯录。 */
	readonly setting: string;
}

interface IStored extends IContextSnapshot {
	/** 生成运行环境和通讯录时，它前面的成员设定和记忆。 */
	readonly basis: string;
	state: IState;
}

export interface ISnapshotDependencies {
	readonly members: Members;
	readonly groups: Groups;
	readonly tools: Tools;
	readonly skills: Skills;
	readonly memories: Memories;
	readonly environment: Environment;
	readonly sandbox: Pick<Sandbox, 'state' | 'check'>;
	/** 成员现在用的模型，配置有误时是 undefined。 */
	readonly currentModel: (member: IMember) => IModelRef | undefined;
}

/**
 * 上下文里会变的固定内容用快照：工具列表在全部输入前面，运行环境和通讯录在开头那条用户消息的最后，一变后面的内容就都命中不了缓存。
 * 快照只在缓存本来就要断的时候重新生成：换了模型、压缩之后、运行时重启；运行环境和通讯录在它前面的成员设定或记忆变了时也跟着换。
 * 其他时候的变动，每次请求前和上一次请求时的状态比，在时间线里追加一条说明。快照里不写时间，时间由收到的内容带着（运行时设计第 5 部分「时间」）。快照只在内存里：升级后工具的说明和参数可能变了。
 */
export class ContextSnapshots {
	private readonly dependencies: ISnapshotDependencies;
	private readonly stored = new Map<string, IStored>();

	constructor(dependencies: ISnapshotDependencies) {
		this.dependencies = dependencies;
	}

	/** 这时用的快照。还没有时（运行时刚启动、压缩之后）临时生成一份，不存下：估算用量、压缩时用。 */
	current(member: IMember): IContextSnapshot {
		const stored = this.stored.get(member.memberId);
		if (!stored) return this.build(member);
		const basis = this.basis(member);
		if (stored.basis === basis) return stored;
		// 前面的成员设定或记忆变了，缓存已经从那里断了，运行环境和通讯录顺带换成最新的。
		const now = this.state(member);
		const next: IStored = {
			...stored, basis, setting: this.setting(member, now),
			state: { ...stored.state, shell: now.shell, workingDirectory: now.workingDirectory, groups: now.groups, contacts: now.contacts },
		};
		this.stored.set(member.memberId, next);
		return next;
	}

	/** 请求前调用：还没有快照、或者换了模型时重新生成并存下。沙箱还在检查时先等检查完，免得一有结果就多一条说明。 */
	async prepare(member: IMember): Promise<void> {
		const model = modelKey(this.dependencies.currentModel(member));
		const stored = this.stored.get(member.memberId);
		if (stored && stored.model === model) {
			this.current(member);
			return;
		}
		if (this.dependencies.sandbox.state().kind === 'checking') await this.dependencies.sandbox.check();
		this.stored.set(member.memberId, this.build(member));
	}

	/**
	 * 沙箱还在检查时等它检查完：工具说明和参数按沙箱能不能用来写，等完再拼才和请求前一致。
	 * 只等，不生成、不存快照（预览用）。检查有结果之前 state() 是 checking，这时工具列表是「没有沙箱」那版。
	 */
	async waitForSandbox(): Promise<void> {
		if (this.dependencies.sandbox.state().kind === 'checking') await this.dependencies.sandbox.check();
	}

	/** 和上一次请求时比，有变动时返回说明，并记下这次的状态。没有存下的快照时不比。 */
	changes(member: IMember): IChangeNotice | undefined {
		const stored = this.stored.get(member.memberId);
		if (!stored) return undefined;
		const previous = stored.state;
		const now = this.state(member);
		// 沙箱正在检查、安装或卸载时不算变动，有了结果再比。
		const sandbox = settling(this.dependencies.sandbox.state().kind) ? previous.sandbox : now.sandbox;
		stored.state = { ...now, sandbox };
		return describeChanges(previous, stored.state, member);
	}

	/** 压缩之后调用：下次请求重新生成。 */
	refresh(memberId: string): void {
		this.stored.delete(memberId);
	}

	private build(member: IMember): IStored {
		const state = this.state(member);
		return {
			model: modelKey(this.dependencies.currentModel(member)),
			tools: this.dependencies.tools.definitions(member.memberId),
			canWatch: state.tools.has('manage_group'),
			canCreateMembers: state.skills.has('manage-members'),
			timeAware: state.timeAware,
			autonomy: state.autonomy,
			setting: this.setting(member, state),
			basis: this.basis(member),
			state,
		};
	}

	private basis(member: IMember): string {
		return `${member.prompt}\u0000${this.dependencies.memories.snapshot(member.memberId)}`;
	}

	private setting(member: IMember, state: IState): string {
		return [this.dependencies.environment.describe(member.memberId), addressBook(state)].join('\n\n');
	}

	/** 每次请求前都要算一遍：成员一次全部取出，没配技能时不读技能目录。 */
	private state(member: IMember): IState {
		const { tools, skills, sandbox, environment, groups, members } = this.dependencies;
		const all = member.skills.length > 0 ? skills.snapshot().skills : [];
		const memberSkills = member.skills.flatMap(name => all.filter(skill => skill.name === name));
		const everyone = new Map(members.list().map(other => [other.memberId, other]));
		const memberGroups = groups.listForMember(member.memberId).flatMap(group => {
			const own = group.members.find(membership => membership.memberId === member.memberId);
			if (group.dissolved || !own) return [];
			const entries = group.members.map(membership => {
				const profile = everyone.get(membership.memberId)!;
				const notes = [profile.type === 'human' ? 'human' : 'AI'];
				if (membership.memberId === member.memberId) notes.push('you');
				return [membership.memberId, formatMemberLabel(profile.name, membership.memberId, notes)] as const;
			});
			const labels = new Map(entries);
			const label = `"${group.name}" (${group.groupId})`;
			const state: IGroupState = { name: group.name, label, ownerId: group.ownerMemberId, watching: own.watching, members: labels };
			return [[group.groupId, state] as const];
		});
		const contacts = [...everyone.values()]
			.filter(other => !other.deleted && other.memberId !== member.memberId && members.canDirectMessage(member, other));
		return {
			tools: new Map(tools.available(member.memberId).map(tool => [tool.name, toolSummary(tool)])),
			skills: new Map(memberSkills.map(skill => [skill.name, listedDescription(skill.description)])),
			sandbox: sandbox.state().kind === 'ready',
			shell: environment.shell(),
			workingDirectory: environment.workingDirectory(member.memberId),
			timeAware: member.timeAwareness,
			autonomy: member.autonomy,
			groups: new Map(memberGroups),
			contacts: new Map(contacts.map(other => [other.memberId, contactLabel(other)])),
		};
	}
}

/** 开头快照里的通讯录，和比较用的状态出自同一份数据。 */
function addressBook(state: IState): string {
	const lines = [
		'# Contacts',
		CONTACTS_INTRO,
		'',
		'## Group chats',
	];
	for (const group of state.groups.values()) {
		const summary = formatGroupSummaryLine(group.label, group.members.get(group.ownerId)!, group.watching);
		lines.push(`- ${summary}`, `  Members: ${[...group.members.values()].join(', ')}`);
	}
	if (state.groups.size === 0) lines.push('None');
	lines.push('', '## Members you can message directly');
	for (const label of state.contacts.values()) lines.push(`- ${label}`);
	if (state.contacts.size === 0) lines.push('None');
	lines.push('', 'The list above is the contact list, not a source line.');
	return lines.join('\n');
}

function modelKey(model: IModelRef | undefined): string | undefined {
	return model && `${model.provider}/${model.model}`;
}

function settling(kind: string): boolean {
	return kind === 'checking' || kind === 'installing' || kind === 'uninstalling';
}

function contactLabel(member: IMember): string {
	return formatMemberLabel(member.name, member.memberId, [member.type === 'human' ? 'human' : 'AI']);
}

/** 两次请求之间的变动：给模型的说明只陈述事实，给用户的概括一句话。没有变动时是 undefined。 */
function describeChanges(previous: IState, now: IState, member: IMember): IChangeNotice | undefined {
	const sections: { title: string; text: string }[] = [];
	const brief: string[] = [];
	const tools: string[] = [];
	const addedTools = [...now.tools].filter(([name]) => !previous.tools.has(name));
	const removedTools = [...previous.tools.keys()].filter(name => !now.tools.has(name));
	if (addedTools.length > 0) {
		tools.push(['New progressive tools:', ...addedTools.map(([name, summary]) => `- ${name}: ${summary}`)].join('\n'));
		brief.push(`新增工具 ${names(addedTools.map(([name]) => name))}`);
	}
	if (removedTools.length > 0) {
		tools.push(['Tools no longer available:', ...removedTools.map(name => `- ${name}`)].join('\n'));
		brief.push(`工具 ${names(removedTools)} 不再可用`);
	}

	const addedSkills = [...now.skills].filter(([name]) => !previous.skills.has(name));
	const removedSkills = [...previous.skills.keys()].filter(name => !now.skills.has(name));
	if (addedSkills.length > 0) {
		tools.push(['New skills:', ...addedSkills.map(([name, description]) => `- ${name}: ${description}`)].join('\n'));
		brief.push(`新增技能 ${names(addedSkills.map(([name]) => name))}`);
	}
	if (removedSkills.length > 0) {
		tools.push(['Skills no longer available:', ...removedSkills.map(name => `- ${name}`)].join('\n'));
		brief.push(`技能 ${names(removedSkills)} 不再可用`);
	}
	if (tools.length) sections.push({ title: 'Tools and skills', text: tools.join('\n\n') });

	const environment: string[] = [];
	// 沙箱只关系到 shell。新增 shell 时它的说明（more_tools 的 describe）是现在的，已经写了沙箱。
	if (now.sandbox !== previous.sandbox && now.tools.has('shell') && previous.tools.has('shell')) {
		environment.push(now.sandbox ? `- Sandbox enabled. ${SANDBOX_RULES}` : '- Commands no longer run in the sandbox.');
		brief.push(now.sandbox ? '命令改为在沙箱中执行' : '命令不再在沙箱中执行');
	}
	const shell = now.shell;
	if (shell.label !== previous.shell.label || shell.syntax !== previous.shell.syntax || shell.hint !== previous.shell.hint) {
		environment.push(`- The shell tool and terminals now use ${shell.label}.
- Use ${shell.syntax} syntax.${shell.hint ? ` ${shell.hint}` : ''}`);
		brief.push(`shell 改用 ${shell.label}`);
	}
	if (now.workingDirectory !== previous.workingDirectory) {
		environment.push(`- Working directory changed to ${now.workingDirectory}.`);
		brief.push(`工作目录改为 ${now.workingDirectory}`);
	}
	if (environment.length) sections.push({ title: 'Environment', text: environment.join('\n') });
	if (now.timeAware !== previous.timeAware) {
		sections.push({ title: 'Time awareness', text: now.timeAware ? 'Time awareness enabled. The runtime will periodically include the receipt time after the content number.' : 'Time awareness disabled. Existing timestamps show when earlier events occurred and do not indicate the current time.' });
		brief.push(now.timeAware ? '开启时间感知' : '关闭时间感知');
	}
	if (now.autonomy !== previous.autonomy) {
		const text = now.autonomy ? autonomyOn(now.skills.has('manage-members'), now.tools.has('manage_group')) : autonomyOff;
		sections.push({ title: 'Autonomous collaboration', text });
		brief.push(now.autonomy ? '开启自主协作' : '关闭自主协作');
	}

	const contacts: string[] = [];
	const joined: string[] = [];
	const changed: string[] = [];
	for (const [groupId, group] of now.groups) {
		const before = previous.groups.get(groupId);
		if (!before) {
			// 开头的通讯录保留原格式。变动通知和消息一样在姓名和 ID 后标明本人。
			const label = (id: string) => id === member.memberId ? `${contactLabel(member)} [you]` : group.members.get(id)!;
			const members = [...group.members.keys()].map(label).join(', ');
			contacts.push(formatGroupJoined(group.label, label(group.ownerId), group.watching, members));
			joined.push(`「${group.name}」`);
			continue;
		}
		const added = [...group.members].filter(([memberId]) => !before.members.has(memberId)).map(([, label]) => label);
		const left = [...before.members].filter(([memberId]) => !group.members.has(memberId)).map(([, label]) => label);
		if (added.length === 0 && left.length === 0) continue;
		const parts: string[] = [];
		if (added.length) parts.push(`- Members added: ${added.join(', ')}`);
		if (left.length) parts.push(`- Members no longer in the group: ${left.join(', ')}`);
		contacts.push(`Group chat ${group.label}
${parts.join('\n')}`);
		changed.push(`「${group.name}」`);
	}
	const gone = [...previous.groups].filter(([groupId]) => !now.groups.has(groupId)).map(([, group]) => group);
	for (const group of gone) contacts.push(`You are no longer in group chat ${group.label}.`);
	if (joined.length > 0) brief.push(`加入群聊${names(joined)}`);
	if (changed.length > 0) brief.push(`群聊${names(changed)}成员变动`);
	if (gone.length > 0) brief.push(`已不在群聊${names(gone.map(group => `「${group.name}」`))}中`);

	const addedContacts = [...now.contacts].filter(([memberId]) => !previous.contacts.has(memberId)).map(([, label]) => label);
	const removedContacts = [...previous.contacts].filter(([memberId]) => !now.contacts.has(memberId)).map(([, label]) => label);
	const direct: string[] = [];
	if (addedContacts.length > 0) {
		direct.push(`- Can now message directly: ${addedContacts.join(', ')}`);
		brief.push(`新增可私聊成员 ${names(addedContacts.map(contactName))}`);
	}
	if (removedContacts.length > 0) {
		direct.push(`- Can no longer message directly: ${removedContacts.join(', ')}`);
		brief.push(`不再可私聊 ${names(removedContacts.map(contactName))}`);
	}
	if (direct.length) contacts.push(direct.join('\n'));
	if (contacts.length) sections.push({ title: 'Contacts', text: contacts.join('\n\n') });

	if (!sections.length) return undefined;
	const text = sections.length === 1
		? `Runtime update | ${sections[0]!.title}\n${sections[0]!.text}`
		: ['Runtime update', ...sections.map(section => `## ${section.title}\n${section.text}`)].join('\n\n');
	return { text, brief: brief.join('；') };
}

/** 名字多时只写前几个和总数。 */
function names(list: readonly string[]): string {
	return list.length > BRIEF_NAMES ? `${list.slice(0, BRIEF_NAMES).join('、')} 等 ${list.length} 个` : list.join('、');
}

/** 通讯录写法「名字(ID，…)」里的名字。 */
function contactName(label: string): string {
	return label.slice(0, label.lastIndexOf(' ('));
}
