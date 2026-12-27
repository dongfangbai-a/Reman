import { isRecord } from '../common/json.ts';
import type { Database } from '../database/database.ts';
import type { Groups } from '../groups/groups.ts';
import type { IMember, Members } from '../members/members.ts';
import type { IMemorySnapshot, Memories } from '../members/memory.ts';
import type { IFunctionTool } from '../models/client.ts';
import type { Sandbox } from '../sandbox/sandbox.ts';
import type { Skills } from '../skills/skills.ts';
import type { Terminals } from '../terminals/terminals.ts';
import type { IChangeNotice, INoticePart, Timeline } from '../timeline/timeline.ts';
import { scriptDeclarations } from '../tools/runToolScript.ts';
import { toolSummary, type IToolListing, type Tools } from '../tools/tools.ts';
import { listedDescription } from '../tools/work/readSkill.ts';
import { developerMessage, userMessage } from './context.ts';
import { describeSandbox, type Environment, type IEnvironmentState } from './environment.ts';
import { BASE_RULES, runtimeRules, TIME_RULES } from './rules.ts';
import { estimateTokens } from './tokens.ts';

const FORMAT_VERSION = 1;
const MAX_EXTRA_TOKENS = 20_000;
const TOOLS = 0;
const RULES = 1;
const SETTINGS = 2;
const KEEP = 3;
type Position = typeof TOOLS | typeof RULES | typeof SETTINGS | typeof KEEP;
type Entries<T> = readonly (readonly [string, T])[];

interface IGroupState {
	readonly label: string;
	readonly ownerId: string;
	readonly watching: boolean;
	readonly members: Entries<string>;
}

interface IState {
	readonly tools: Entries<{ summary: string; group: string | null }>;
	readonly listing: IToolListing;
	readonly environment: IEnvironmentState;
	readonly timeAware: boolean;
	readonly groups: Entries<IGroupState>;
	readonly contacts: Entries<string>;
}

interface IOpening {
	readonly tools: readonly IFunctionTool[];
	readonly name: string;
	readonly prompt: string;
	readonly baseRules: string;
	readonly timeRules: string | null;
	readonly a: string;
	readonly b: string;
	readonly state: IState;
}

interface IActive {
	readonly part: INoticePart;
	readonly itemId: number;
	readonly conflicts: readonly number[];
}

interface IStored {
	readonly opening: IOpening;
	readonly observed: IState;
	readonly active: Entries<IActive>;
	readonly terminals: Entries<{ state: string; title: string; itemId?: number; runningItemId?: number; exitedItemId?: number }>;
}

interface ISavedRow { readonly format_version: number; readonly payload: string }

export interface IContextSnapshot {
	readonly tools: readonly IFunctionTool[];
	readonly prefix: readonly [object, object];
	readonly memory: string;
	readonly notices: readonly IChangeNotice[];
}

interface IDecision extends IContextSnapshot {
	readonly stored: IStored;
	readonly memoryState: IMemorySnapshot;
	readonly memoryFileValue: string | undefined;
	readonly consumeTerminals: readonly string[];
	readonly placements: readonly (readonly string[])[];
}

export interface ISnapshotDependencies {
	readonly db: Database;
	readonly timeline: Timeline;
	readonly terminals: Terminals;
	readonly members: Members;
	readonly groups: Groups;
	readonly tools: Tools;
	readonly skills: Skills;
	readonly memories: Memories;
	readonly environment: Environment;
	readonly sandbox: Pick<Sandbox, 'state' | 'check'>;
	readonly connectingTools: () => ReadonlySet<string>;
}

/** 前缀、已观察状态和仍可恢复的说明随成员持久化。 */
export class ContextSnapshots {
	private readonly dependencies: ISnapshotDependencies;
	private readonly parsed = new Map<string, { readonly payload: string; readonly value: IStored }>();

	constructor(dependencies: ISnapshotDependencies) {
		this.dependencies = dependencies;
	}

	async waitForSandbox(): Promise<void> {
		if (this.dependencies.sandbox.state().kind === 'checking') await this.dependencies.sandbox.check();
	}

	current(member: IMember): IContextSnapshot {
		return this.resolve(member);
	}

	/** T 的已发范围由整理路径提供。普通准备不会传入这个选项。 */
	prepare(member: IMember, compaction?: { readonly reusableTokens: number | undefined }, currentTools = false): IContextSnapshot {
		const { db, timeline, memories, members, terminals } = this.dependencies;
		const memberId = member.memberId;
		return db.transaction(() => {
			const decision = this.resolve(member, compaction, currentTools);
			const active = new Map(decision.stored.active);
			const terminalState = new Map(decision.stored.terminals);
			for (const [index, notice] of decision.notices.entries()) {
				const itemId = timeline.appendChangeNotice(memberId, notice);
				for (const key of decision.placements[index]!) {
					const value = active.get(key);
					if (value) active.set(key, { ...value, itemId });
					if (key.startsWith('terminal:')) {
						const id = key.slice('terminal:'.length);
						const terminal = terminalState.get(id);
						if (terminal) terminalState.set(id, { ...terminal, itemId,
							...(terminal.state === 'running' && { runningItemId: itemId }),
							...(terminal.state === 'exited' && { exitedItemId: itemId }),
						});
					}
				}
			}
			for (const terminalId of decision.consumeTerminals) terminals.consumeState(memberId, terminalId);
			const value: IStored = { ...decision.stored, active: [...active], terminals: [...terminalState] };
			const payload = JSON.stringify(value);
			const previous = db.get<ISavedRow>('SELECT format_version, payload FROM context_snapshots WHERE member_id = ?', memberId);
			if (previous?.format_version !== FORMAT_VERSION || previous.payload !== payload) {
				db.run(`INSERT INTO context_snapshots (member_id, format_version, payload, updated_at) VALUES (?, ?, ?, ?)
					ON CONFLICT(member_id) DO UPDATE SET format_version = excluded.format_version, payload = excluded.payload, updated_at = excluded.updated_at`,
				memberId, FORMAT_VERSION, payload, Date.now());
				db.afterCommit(() => this.parsed.set(memberId, { payload, value }));
			}
			if (decision.memoryFileValue !== undefined) members.saveMemory(memberId, decision.memoryFileValue);
			memories.persist(memberId, decision.memoryState);
			return { ...decision, notices: [] };
		});
	}

	forget(memberId: string): void {
		this.parsed.delete(memberId);
	}

	private resolve(member: IMember, compaction?: { readonly reusableTokens: number | undefined }, currentTools = false): IDecision {
		const { tools, memories, environment } = this.dependencies;
		const { snapshot: memory, fileValue } = memories.observe(member.memberId);
		const previous = this.load(member.memberId);
		const available = tools.available(member.memberId);
		const state = this.collect(member, available, previous?.observed);
		const prompt = member.prompt.trim();
		const settings = (value: IState, profile: string, memoryText: string) => [
			profile && `# Member profile\nIf the following settings conflict with the runtime rules, the runtime rules take precedence.\n\n${profile}`,
			memorySection(memoryText), environment.describe(value.environment), addressBook(value),
		].filter(Boolean).join('\n\n');
		const old = previous?.opening;
		let position: Position = KEEP;
		if (!old) position = TOOLS;
		else {
			const direct = new Map(available.filter(tool => !tool.progressive).map(tool => [tool.name, tool]));
			const declarations = new Map(state.listing.scripts);
			// 升级后按内置工具的新披露方式更新旧快照，动态工具组仍走原有的变更通知。
			const disclosureChanged = old.state.listing.progressive.some(([name]) => direct.has(name) && !direct.get(name)!.group)
				|| available.some(tool => tool.defaultPolicy === undefined && tool.progressive
					&& !old.state.listing.progressive.some(([name]) => name === tool.name));
			const fixedToolChanged = disclosureChanged || old.tools.some(definition => {
				const tool = direct.get(definition.name);
				return tool !== undefined && !equal(definition, tools.definition(member.memberId, tool, old.state.listing));
			}) || (old.tools.some(tool => tool.name === 'run_tool_script') && direct.has('run_tool_script')
				&& old.state.listing.scripts.some(([name, declaration]) => declarations.has(name) && declarations.get(name) !== declaration));
			if (fixedToolChanged) position = TOOLS;
			else if (old.name !== member.name || old.baseRules !== BASE_RULES || (old.timeRules !== null && old.timeRules !== TIME_RULES)
				|| old.a !== identity(member.memberId, old.name, runtimeRules(old.timeRules !== null))) position = RULES;
			else if (prompt !== old.prompt || (memory.pending === 'user' && memory.opening !== memory.known)
				|| old.b !== settings(old.state, old.prompt, memory.opening)) position = SETTINGS;
			if (compaction) {
				const facts = diff(old.state, state);
				const pending = [facts.some(fact => fact.position === TOOLS), facts.some(fact => fact.position === RULES),
					facts.some(fact => fact.position === SETTINGS) || memory.opening !== memory.known];
				const costs = [estimateTokens(old.tools), estimateTokens([developerMessage(old.a)]), estimateTokens([userMessage(old.b)])];
				position = choosePosition(position, pending, costs, compaction.reusableTokens);
			}
		}
		// 等待后的实际调用使用当前工具声明，工具和权限变化不改变已经提交的调度决定。
		if (currentTools) {
			const current = tools.definitions(member.memberId, available, state.listing);
			if (!old || !equal(old.tools, current)) position = TOOLS;
		}
		const opening: IOpening = {
			tools: position === TOOLS ? tools.definitions(member.memberId, available, state.listing) : old!.tools,
			name: position <= RULES ? member.name : old!.name,
			prompt: position <= SETTINGS ? prompt : old!.prompt,
			baseRules: position <= RULES ? BASE_RULES : old!.baseRules,
			timeRules: position <= RULES ? state.timeAware ? TIME_RULES : null : old!.timeRules,
			a: position <= RULES ? identity(member.memberId, member.name, runtimeRules(state.timeAware)) : old!.a,
			b: position <= SETTINGS ? settings(state, prompt, memory.known) : old!.b,
			state: {
				tools: position === TOOLS ? state.tools : old!.state.tools,
				listing: position === TOOLS ? state.listing : old!.state.listing,
				timeAware: position <= RULES ? state.timeAware : old!.state.timeAware,
				environment: position <= SETTINGS ? state.environment : old!.state.environment,
				groups: position <= SETTINGS ? state.groups : old!.state.groups,
				contacts: position <= SETTINGS ? state.contacts : old!.state.contacts,
			},
		};
		const nextMemory = position <= SETTINGS ? { ...memory, opening: memory.known, pending: null, notified: null } : memory;
		const { notices, active, placements, consumeTerminals, terminals } = this.notices(member.memberId, opening, state, previous, nextMemory, !!compaction);
		const notified = active.get('memory');
		return {
			tools: opening.tools, prefix: [developerMessage(opening.a), userMessage(opening.b)], memory: nextMemory.opening,
			notices, placements, consumeTerminals, memoryFileValue: fileValue,
			stored: { opening, observed: stabilizeState(previous?.observed, state), active: [...active], terminals },
			memoryState: { ...nextMemory, notified: notified && notified.part.value === JSON.stringify(nextMemory.known) ? nextMemory.known : null },
		};
	}

	private notices(memberId: string, opening: IOpening, state: IState, previous: IStored | undefined, memory: IMemorySnapshot, compacted: boolean) {
		const { timeline, terminals } = this.dependencies;
		const previousActive = new Map(previous?.active);
		const terminalState = new Map(previous?.terminals);
		const known = terminals.states(memberId);
		const sessions = new Map(terminals.list().filter(terminal => terminal.createdBy === memberId).map(terminal => [terminal.terminalId, terminal]));
		const referenced = [...previousActive.values()].flatMap(entry => [entry.itemId, ...entry.conflicts]);
		for (const entry of terminalState.values()) referenced.push(entry.itemId ?? 0, entry.runningItemId ?? 0, entry.exitedItemId ?? 0);
		const items = timeline.getMany(memberId, [...new Set(referenced.filter(id => id > 0))]);
		const visible = (id: number | undefined) => id !== undefined && items.get(id)?.contextState === 'visible';
		const active = new Map<string, IActive>();
		const append: INoticePart[] = [];
		const restore = new Map<number, INoticePart[]>();
		const actual = new Map(diff(opening.state, state).map(fact => [fact.key, fact]));
		const events = previous ? diff(previous.observed, state) : [];
		const changed = new Map(events.map(fact => [fact.key, fact]));
		if (memory.opening !== memory.known && (compacted || (previousActive.has('memory') && memory.notified === memory.known))) {
			const text = memory.known ? `The following is your latest full memory and supersedes the memory at the start.\n\n${memory.known}`
				: 'Your long-term memory is now empty. This supersedes the memory at the start.';
			actual.set('memory', fact('memory', SETTINGS, 'Memory', text, '更新长期记忆', memory.known));
		}
		const consumeTerminals: string[] = [];
		const termIds = new Set([...known.map(row => row.terminal_id), ...terminalState.keys(), ...sessions.keys()]);
		for (const id of termIds) {
			const row = known.find(value => value.terminal_id === id);
			const session = sessions.get(id);
			const old = terminalState.get(id);
			const key = `terminal:${id}`;
			const covers = timeline.terminalObservation(memberId, id);
			const running = covers?.state === 'running' ? covers.itemId : visible(old?.runningItemId) ? old?.runningItemId : timeline.terminalObservation(memberId, id, 'running')?.itemId;
			const oldExited = old?.exitedItemId ?? (old?.state === 'exited' ? old.itemId : undefined);
			const exited = covers?.state === 'exited' ? covers.itemId : visible(oldExited) ? oldExited
				: covers?.state === 'closed' ? timeline.terminalObservation(memberId, id, 'exited')?.itemId : undefined;
			const previousState = row?.state ?? old?.state;
			const state = session?.status ?? (previousState === 'running' || previousState === 'exited' ? 'restarted' : previousState);
			const observed = { ...(running !== undefined && { runningItemId: running }), ...(exited !== undefined && { exitedItemId: exited }) };
			if (!state) continue;
			const title = session?.title ?? old?.title ?? '';
			if (row && row.state !== 'running') consumeTerminals.push(id);
			const covered = covers?.state === state;
			if (state === 'running' || state === 'exited' && session) {
				terminalState.set(id, { state, title, ...observed, ...(covered ? { itemId: covers.itemId } : old?.itemId !== undefined ? { itemId: old.itemId } : {}) });
				if (!covered) actual.set(key, fact(key, KEEP, 'Terminals', state === 'running' ? `- Running: ${id} (${title})` : `- ${id} exited. Its terminal screen is still available.`, '终端状态变更', [state, title]));
			} else if (row?.state === 'restarted' || running !== undefined || exited !== undefined) {
				terminalState.set(id, { state, title, ...observed });
				if (!covered) actual.set(key, fact(key, KEEP, 'Terminals', state === 'restarted'
					? `The runtime restarted. Your previous terminal ${id} is no longer available.` : `Terminal ${id} was closed and is no longer available.`, '旧终端已失效', state));
			} else {
				terminalState.delete(id);
			}
		}
		const keys = new Set([...actual.keys(), ...changed.keys(), ...previousActive.keys()]);
		for (const key of keys) {
			const saved = previousActive.get(key);
			const needed = actual.get(key);
			const update = changed.get(key);
			const conflicts = [...(saved?.conflicts ?? [])].filter(visible);
			const oldVisible = saved && visible(saved.itemId);
			let part: INoticePart | undefined = needed;
			if (!needed) {
				if (key.startsWith('terminal:') || key === 'sandbox' && !state.environment.hasShell) continue;
				if (key === 'memory' && memory.pending === 'member' && !compacted) {
					if (oldVisible && !saved.part.correction && !conflicts.includes(saved.itemId)) conflicts.push(saved.itemId);
					if (conflicts.length > 0 && saved) active.set(key, { ...saved, conflicts });
					continue;
				}
				if (oldVisible && !saved.part.correction) conflicts.push(saved.itemId);
				if (conflicts.length > 0) part = correction(key, saved?.part, update);
			}
			if (!part) continue;
			if (saved && samePart(saved.part, part)) {
				active.set(key, { ...saved, conflicts });
				if (!oldVisible) {
					const parts = restore.get(saved.itemId) ?? [];
					parts.push(saved.part);
					restore.set(saved.itemId, parts);
				}
				continue;
			}
			if (oldVisible && !saved.part.correction && !conflicts.includes(saved.itemId)) conflicts.push(saved.itemId);
			active.set(key, { itemId: 0, part, conflicts });
			append.push(part);
		}
		const notices: IChangeNotice[] = [];
		const placements: string[][] = [];
		for (const [id, parts] of [...restore].sort(([a], [b]) => a - b)) {
			const item = items.get(id);
			const original = item?.kind === 'change_notice' ? item.notice : undefined;
			const ordered = original?.parts?.flatMap(part => parts.filter(candidate => candidate.key === part.key)) ?? parts;
			notices.push(original?.parts?.length === ordered.length ? original : renderNotice(ordered));
			placements.push(ordered.map(part => part.key));
		}
		if (append.length) {
			notices.push(renderNotice(append));
			placements.push(append.map(part => part.key));
		}
		return { notices, placements, active, consumeTerminals, terminals: [...terminalState] };
	}

	private load(memberId: string): IStored | undefined {
		const { db, memories } = this.dependencies;
		const row = db.get<ISavedRow>('SELECT format_version, payload FROM context_snapshots WHERE member_id = ?', memberId);
		if (row?.format_version !== FORMAT_VERSION || !memories.stored(memberId)) return undefined;
		const cached = this.parsed.get(memberId);
		if (cached?.payload === row.payload) return cached.value;
		try {
			const value: unknown = JSON.parse(row.payload);
			if (!validStorage(value)) return undefined;
			const ids = [...value.active.flatMap(([, entry]) => [entry.itemId, ...entry.conflicts]), ...value.terminals.flatMap(([, entry]) => [entry.itemId, entry.runningItemId, entry.exitedItemId])]
				.filter((id): id is number => id !== undefined);
			if (ids.length && db.get(`SELECT 1 FROM timeline_items WHERE item_id IN (SELECT value FROM json_each(?)) AND member_id <> ? LIMIT 1`, JSON.stringify(ids), memberId)) return undefined;
			return value;
		} catch {
			return undefined;
		}
	}

	private collect(member: IMember, available: ReturnType<Tools['available']>, previous: IState | undefined): IState {
		const { skills, groups, members, environment } = this.dependencies;
		const skillList = new Map(member.skills.length > 0 ? skills.snapshot().skills.map(skill => [skill.name, skill]) : []);
		const everyone = new Map(members.list().map(other => [other.memberId, other]));
		const memberGroups: Entries<IGroupState> = groups.listForMember(member.memberId).flatMap(group => {
			const own = group.members.find(membership => membership.memberId === member.memberId);
			if (group.dissolved || !own) return [];
			const entries = group.members.flatMap(({ memberId }) => {
				const profile = everyone.get(memberId);
				return profile ? [[memberId, `${memberLabel(profile)}${memberId === member.memberId ? ' [you]' : ''}`] as const] : [];
			});
			return [[group.groupId, { label: `"${group.name}" (${group.groupId})`, ownerId: group.ownerMemberId, watching: own.watching, members: entries }]];
		});
		const contacts: Entries<string> = [...everyone.values()]
			.filter(other => !other.deleted && other.memberId !== member.memberId && members.canDirectMessage(member, other))
			.map(other => [other.memberId, memberLabel(other)]);
		const toolState = new Map(available.map(tool => [tool.name, { summary: toolSummary(tool), group: tool.group ?? null }]));
		const progressive = new Map(available.filter(tool => tool.progressive).map(tool => [tool.name, toolSummary(tool)]));
		const connecting = this.dependencies.connectingTools();
		for (const [name, info] of previous?.tools ?? []) {
			if (!toolState.has(name) && info.group && connecting.has(info.group) && member.tools?.includes(info.group)) {
				toolState.set(name, info);
				const summary = previous?.listing.progressive.find(([key]) => key === name)?.[1];
				if (summary !== undefined) progressive.set(name, summary);
			}
		}
		return {
			tools: [...toolState],
			listing: { skills: member.skills.flatMap(name => {
				const skill = skillList.get(name);
				return skill ? [[name, listedDescription(skill.description)]] : [];
			}), progressive: [...progressive], scripts: scriptDeclarations(available) },
			environment: environment.collect(member.memberId, toolState.has('shell')),
			timeAware: member.timeAwareness, groups: memberGroups, contacts,
		};
	}
}

export function choosePosition(forced: Position, pending: readonly boolean[], costs: readonly number[], reusableTokens: number | undefined): Position {
	for (const position of [TOOLS, RULES, SETTINGS] as const) {
		if (position >= forced) break;
		if (!pending[position] || (forced === KEEP && reusableTokens === undefined)) continue;
		const tokens = costs.slice(position, forced).reduce((sum, cost) => sum + cost, forced === KEEP ? reusableTokens! : 0);
		if (tokens <= MAX_EXTRA_TOKENS) return position;
	}
	return forced;
}

export function memorySection(memory: string): string | undefined {
	return memory ? `# Your memory\nThis is what you wrote down yourself.\n\n${memory}` : undefined;
}

function identity(memberId: string, name: string, rules: string): string {
	return `# Identity\n- Name: ${name}\n- Member ID: ${memberId}\n\n${rules}`;
}

function memberLabel(member: IMember): string {
	return `${member.name} (${member.memberId}, ${member.type === 'human' ? 'human' : 'AI'})`;
}

function addressBook(state: IState): string {
	const lines = ['# Contacts', '', '## Group chats'];
	for (const [, group] of state.groups) {
		const creator = group.members.find(([id]) => id === group.ownerId)?.[1] ?? group.ownerId;
		lines.push(`- ${group.label} | Creator: ${creator} | Following: ${group.watching ? 'Yes' : 'No'}`, `  Members: ${group.members.map(([, label]) => label).join(', ')}`);
	}
	if (!state.groups.length) lines.push('None');
	lines.push('', '## Direct contacts');
	for (const [, label] of state.contacts) lines.push(`- ${label}`);
	if (!state.contacts.length) lines.push('None');
	return lines.join('\n');
}

interface IFact extends INoticePart { readonly position: Position }

function fact(key: string, position: Position, title: string, text: string, brief: string, value: unknown): IFact {
	return { key, position, title, text, brief, value: JSON.stringify(value) };
}

function diff(before: IState, now: IState): IFact[] {
	const facts: IFact[] = [];
	const toolFacts = (key: 'tool' | 'skill', previous: Entries<string>, current: Entries<string>) => {
		for (const [name, summary] of difference(previous, current)) {
			const type = key === 'tool' ? 'tool' : 'skill';
			const title = 'Tools and skills';
			const text = summary === undefined ? `- ${name} is no longer available.` : key === 'tool'
				? `New tools:\n- ${name}: ${summary}\nUse more_tools describe to read its definition and more_tools call to run it.`
				: `New skills:\n- ${name}: ${summary}`;
			facts.push(fact(`${key}:${name}`, TOOLS, title, text, `${summary === undefined ? '已停用' : '可用'} ${type} ${name}`, summary ?? null));
		}
	};
	toolFacts('tool', before.tools.map(([name, info]) => [name, info.summary]), now.tools.map(([name, info]) => [name, info.summary]));
	toolFacts('skill', before.listing.skills, now.listing.skills);
	if (now.timeAware !== before.timeAware) facts.push(fact('time', RULES, 'Time awareness', now.timeAware
		? 'Time awareness enabled. The runtime will periodically include the receipt time after the content number.'
		: 'Time awareness disabled. Existing timestamps show when earlier events occurred and do not indicate the current time.',
		now.timeAware ? '开启时间感知' : '关闭时间感知', now.timeAware));
	const current = now.environment;
	const old = before.environment;
	if (current.directory !== old.directory) facts.push(fact('directory', SETTINGS, 'Environment', `- Working directory changed to ${current.directory}.`, `工作目录改为 ${current.directory}`, current.directory));
	if (!equal(current.shell, old.shell)) facts.push(fact('shell', SETTINGS, 'Environment', `- The shell tool and terminals now use ${current.shell.label}.\n- Use ${current.shell.syntax} syntax.${current.shell.hint ? ` ${current.shell.hint}` : ''}`, `shell 改用 ${current.shell.label}`, current.shell));
	if (current.os !== old.os) facts.push(fact('os', SETTINGS, 'Environment', `- Operating system: ${current.os}`, `操作系统 ${current.os}`, current.os));
	if (current.hasShell && (!old.hasShell || current.sandbox !== old.sandbox)) facts.push(fact('sandbox', SETTINGS, 'Environment', describeSandbox(current.sandbox), current.sandbox ? '启用命令沙箱' : '停用命令沙箱', current.sandbox));
	for (const [id, label, previous] of difference(before.contacts, now.contacts)) {
		facts.push(fact(`contact:${id}`, SETTINGS, 'Contacts', label ? `- Can now message directly: ${label}` : `- Can no longer message directly: ${previous}`,
			label ? '新增可私聊成员' : '不再可私聊', label ?? null));
	}
	for (const [id, group, previous] of difference(before.groups, now.groups, sameGroup)) {
		const text = group ? [`Group chat ${group.label}`, `- Creator: ${group.members.find(([key]) => key === group.ownerId)?.[1] ?? group.ownerId}`, `- Following: ${group.watching ? 'Yes' : 'No'}`, `- Members: ${group.members.map(([, label]) => label).join(', ')}`].join('\n')
			: `You are no longer in group chat ${previous?.label ?? id}.`;
		facts.push(fact(`group:${id}`, SETTINGS, 'Contacts', text, '群聊状态变更', group ? [group.label, group.ownerId, group.watching, [...group.members].sort()] : null));
	}
	return facts;
}

function correction(key: string, saved: INoticePart | undefined, update: IFact | undefined): INoticePart {
	const title = update?.title ?? saved?.title ?? 'Environment';
	const subject = key === 'memory' ? 'your long-term memory' : key === 'time' ? 'time awareness' : key === 'sandbox' ? 'the shell sandbox state'
		: key === 'directory' ? 'the working directory' : key === 'shell' ? 'the shell' : key === 'os' ? 'the operating system' : key.replace(':', ' ');
	return { key, title, correction: true, value: 'opening', brief: '当前状态以开头为准', text: `For ${subject}, the opening of the context is current. Disregard earlier updates about it.` };
}

function renderNotice(parts: readonly INoticePart[]): IChangeNotice {
	const sections = new Map<string, string[]>();
	for (const part of parts) {
		const lines = sections.get(part.title) ?? [];
		lines.push(part.text);
		sections.set(part.title, lines);
	}
	const titles = [...sections];
	const text = titles.length === 1 ? `Runtime update | ${titles[0]![0]}\n${titles[0]![1].join('\n')}`
		: ['Runtime update', ...titles.map(([title, lines]) => `## ${title}\n${lines.join('\n')}`)].join('\n\n');
	return { text, brief: [...new Set(parts.map(part => part.brief))].join('；'), parts };
}

function samePart(left: INoticePart, right: INoticePart): boolean {
	return left.value === right.value && left.text === right.text && left.correction === right.correction;
}

function equal(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function difference<T>(before: Entries<T>, now: Entries<T>, same: (left: T | undefined, right: T | undefined) => boolean = equal): [string, T | undefined, T | undefined][] {
	const old = new Map(before);
	const current = new Map(now);
	return [...new Set([...current.keys(), ...old.keys()])].flatMap(key => same(old.get(key), current.get(key)) ? [] : [[key, current.get(key), old.get(key)]]);
}

function sameGroup(left: IGroupState | undefined, right: IGroupState | undefined): boolean {
	if (!left || !right) return left === right;
	return left.label === right.label && left.ownerId === right.ownerId && left.watching === right.watching && difference(left.members, right.members).length === 0;
}

function stabilizeState(previous: IState | undefined, state: IState): IState {
	if (!previous) return state;
	return {
		...state,
		tools: difference(previous.tools, state.tools).length === 0 ? previous.tools : state.tools,
		listing: difference(previous.listing.skills, state.listing.skills).length === 0
			&& difference(previous.listing.progressive, state.listing.progressive).length === 0
			&& difference(previous.listing.scripts, state.listing.scripts).length === 0 ? previous.listing : state.listing,
		groups: difference(previous.groups, state.groups, sameGroup).length === 0 ? previous.groups : state.groups,
		contacts: difference(previous.contacts, state.contacts).length === 0 ? previous.contacts : state.contacts,
	};
}

function validStorage(value: unknown): value is IStored {
	if (!isRecord(value) || !isRecord(value.opening)) return false;
	const opening = value.opening;
	const text = (value: unknown): value is string => typeof value === 'string';
	const id = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
	const part = (value: unknown) => isRecord(value) && ['key', 'title', 'text', 'brief', 'value'].every(key => text(value[key]))
		&& (value.correction === undefined || typeof value.correction === 'boolean');
	const entries = (value: unknown, test: (entry: unknown) => boolean): boolean => Array.isArray(value)
		&& value.every(entry => Array.isArray(entry) && entry.length === 2 && text(entry[0]) && test(entry[1]))
		&& new Set(value.map(entry => entry[0])).size === value.length;
	const group = (value: unknown) => isRecord(value) && text(value.label) && text(value.ownerId) && typeof value.watching === 'boolean' && entries(value.members, text);
	const state = (value: unknown) => {
		if (!isRecord(value) || !isRecord(value.listing) || !isRecord(value.environment) || !isRecord(value.environment.shell)) return false;
		const env = value.environment;
		const shell = env.shell as Record<string, unknown>;
		return text(env.os) && text(env.directory) && typeof env.hasShell === 'boolean' && typeof env.sandbox === 'boolean'
			&& text(shell.label) && text(shell.syntax) && (shell.hint === null || text(shell.hint)) && typeof value.timeAware === 'boolean'
			&& entries(value.tools, item => isRecord(item) && text(item.summary) && (item.group === null || text(item.group)))
			&& entries(value.listing.skills, text) && entries(value.listing.progressive, text) && entries(value.listing.scripts, text)
			&& entries(value.groups, group) && entries(value.contacts, text);
	};
	return ['a', 'b', 'name', 'prompt', 'baseRules'].every(key => text(opening[key])) && (opening.timeRules === null || text(opening.timeRules))
		&& Array.isArray(opening.tools) && opening.tools.every(tool => isRecord(tool) && text(tool.name) && tool.type === 'function' && text(tool.description) && isRecord(tool.parameters) && tool.strict === false)
		&& new Set(opening.tools.map(tool => tool.name)).size === opening.tools.length
		&& state(opening.state) && state(value.observed)
		&& entries(value.active, entry => isRecord(entry) && part(entry.part) && id(entry.itemId) && Array.isArray(entry.conflicts) && entry.conflicts.every(id))
		&& entries(value.terminals, entry => isRecord(entry) && typeof entry.state === 'string' && ['running', 'exited', 'closed', 'restarted'].includes(entry.state)
			&& text(entry.title) && [entry.itemId, entry.runningItemId, entry.exitedItemId].every(reference => reference === undefined || id(reference)));
}
