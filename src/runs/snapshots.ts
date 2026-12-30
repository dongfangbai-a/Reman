import { isRecord } from '../common/json.ts';
import type { Database } from '../database/database.ts';
import type { Groups } from '../groups/groups.ts';
import type { IMember, Members } from '../members/members.ts';
import { MEMORY_LIMIT, type IMemorySnapshot, type Memories } from '../members/memory.ts';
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
	/** 本次准备时文件的最新全文，与开头及通知的投影同步观察。 */
	readonly knownMemory: string;
	/** 回放中已单独说明最新记忆的条目（如有），供整理避免重复全文。 */
	readonly memoryNoticeId?: number;
	/** 只覆盖需移除过时记忆的可见说明；null 表示整条不回放。时间线原文不动。 */
	readonly memoryReplay: ReadonlyMap<number, string | null>;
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
			const memory = active.get('memory');
			return { ...decision, notices: [], memoryNoticeId: memory && rememberedMemory(memory.part) === decision.knownMemory ? memory.itemId : undefined };
		});
	}

	forget(memberId: string): void {
		this.parsed.delete(memberId);
	}

	/** 未同时准备前缀的读者（如用量估算）也按当前记忆筛选，只读相关条目。 */
	memoryReplay(memberId: string): ReadonlyMap<number, string | null> {
		const { timeline, memories } = this.dependencies;
		const items = timeline.visibleMemoryNotices(memberId);
		if (!items.length) return new Map();
		const memory = memories.observe(memberId).snapshot;
		const baseline = this.load(memberId)?.active.find(([key]) => key === 'memory')?.[1];
		return projectMemory(items, baseline, needsWarningRefresh(memory) ? null : replayMemory(memory)).replay;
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
				|| needsWarningRefresh(memory, !!compaction) || old.b !== settings(old.state, old.prompt, memory.opening)) position = SETTINGS;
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
		const { notices, active, placements, consumeTerminals, terminals, memoryReplay } = this.notices(member.memberId, opening, state, previous, nextMemory, !!compaction);
		const notified = active.get('memory');
		return {
			tools: opening.tools, prefix: [developerMessage(opening.a), userMessage(opening.b)], memory: nextMemory.opening, knownMemory: nextMemory.known,
			notices, placements, consumeTerminals, memoryReplay, memoryNoticeId: notified?.itemId && rememberedMemory(notified.part) === nextMemory.known ? notified.itemId : undefined, memoryFileValue: fileValue,
			stored: { opening, observed: stabilizeState(previous?.observed, state), active: [...active], terminals },
			memoryState: { ...nextMemory, notified: notified ? rememberedMemory(notified.part) : null },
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
		const sync = new Set<string>();
		const actual = new Map(diff(opening.state, state).map(fact => [fact.key, fact]));
		const changed = new Map((previous ? diff(previous.observed, state) : []).map(fact => [fact.key, fact]));
		// shell 停用已有工具通知；若仍需纠正沙箱说明，也算真实变化而非整理同步。
		if (previous?.observed.environment.hasShell && !state.environment.hasShell) changed.set('sandbox', effectiveFact('sandbox', state)!);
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
			if (key === 'memory') continue;
			const saved = previousActive.get(key);
			const needed = actual.get(key);
			const update = changed.get(key);
			const terminal = key.startsWith('terminal:');
			if (terminal && !needed) continue;
			const oldVisible = saved !== undefined && visible(saved.itemId);
			const conflicts = new Set((saved?.conflicts ?? []).filter(visible));
			if (oldVisible) conflicts.add(saved.itemId);
			// 最后一条仍然正确就沿用；保留更早的可见声明，以免整理摘掉后又露出旧冲突。
			const lastId = [...conflicts].reduce((latest, id) => Math.max(latest, id), 0);
			const lastItem = items.get(lastId);
			const lastPart = lastId === saved?.itemId ? saved.part : lastItem?.kind === 'change_notice' && Array.isArray(lastItem.notice.parts)
				? lastItem.notice.parts.find(candidate => candidate?.key === key) : undefined;
			const part = terminal ? needed : effectiveFact(key, state, update?.label ?? saved?.part.label ?? legacyLabel(saved?.part)
				?? lastPart?.label ?? legacyLabel(lastPart) ?? needed?.label ?? openingLabel(key, opening.state));
			if (!part) continue;
			const matches = saved !== undefined && sameFact(saved.part, part);
			const matchesLast = lastPart && (sameFact(lastPart, part) || lastPart.value === 'opening' && !needed);
			if (matchesLast && (!terminal || oldVisible)) {
				conflicts.delete(lastId);
				active.set(key, { itemId: lastId, part: lastPart, conflicts: [...conflicts] });
				continue;
			}
			if (!needed && !lastId) continue;
			if (compacted && !update && !terminal) sync.add(key);
			const next = { ...part, brief: sync.has(key) ? synchronizedBrief(part, this.dependencies.tools) : update?.brief ?? part.brief };
			active.set(key, { itemId: 0, part: next, conflicts: [...conflicts] });
			if (saved && (matches || saved.part.value === 'opening') && !oldVisible) {
				const parts = restore.get(saved.itemId) ?? [];
				parts.push(next);
				restore.set(saved.itemId, parts);
			} else append.push(next);
		}
		// 「最后一次已同步」由持久化条目 ID 确定，不按文字向更古老的通知回找。
		const prior = previousActive.get('memory');
		const baseline = replayMemory(memory, compacted);
		const { replay: memoryReplay, latest } = projectMemory(timeline.visibleMemoryNotices(memberId), prior, baseline);
		if (latest) active.set('memory', latest);
		else if (memory.opening !== memory.known && (compacted || memory.notified === memory.known)) {
			const part = memoryFact(memory.known);
			active.set('memory', { itemId: 0, part, conflicts: [] });
			if (compacted && (prior?.part.value === part.value || memory.pending !== 'compaction')) sync.add('memory');
			if (prior?.part.value === part.value && !visible(prior.itemId)) {
				const parts = restore.get(prior.itemId) ?? [];
				parts.push(part);
				restore.set(prior.itemId, parts);
			} else append.push(part);
		}
		const notices: IChangeNotice[] = [];
		const placements: string[][] = [];
		for (const [id, parts] of [...restore].sort(([a], [b]) => a - b)) {
			const item = items.get(id);
			const original = item?.kind === 'change_notice' ? item.notice : undefined;
			const ordered = Array.isArray(original?.parts) ? original.parts.flatMap(part => parts.filter(candidate => candidate.key === part?.key)) : parts;
			for (const part of parts) if (!ordered.includes(part)) ordered.push(part);
			notices.push(renderNotice(ordered, sync));
			placements.push(ordered.map(part => part.key));
		}
		if (append.length) {
			notices.push(renderNotice(append, sync));
			placements.push(append.map(part => part.key));
		}
		return { notices, placements, active, consumeTerminals, terminals: [...terminalState], memoryReplay };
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
	return memory ? `# Your memory\n${fullMemory('This is what you wrote down yourself.', memory)}` : undefined;
}

function fullMemory(intro: string, memory: string): string {
	const warning = memory.length > MEMORY_LIMIT
		? `Your memory contains ${memory.length} characters, exceeding the limit of ${MEMORY_LIMIT}.\nUse manage_memory to merge or trim it yourself.\n\n` : '';
	return `${warning}${intro}\n\n${memory}`;
}

function memoryFact(memory: string): IFact {
	return fact('memory', SETTINGS, 'Memory', memory ? fullMemory('The following is your latest full memory.', memory)
		: 'Your long-term memory is now empty.', memory ? '更新长期记忆' : '清空长期记忆', memory);
}

type MemoryNotice = ReturnType<Timeline['visibleMemoryNotices']>[number];

function rememberedMemory(part: INoticePart): string | null {
	if (part.correction) return null;
	try {
		const value: unknown = JSON.parse(part.value);
		return typeof value === 'string' ? value : null;
	} catch { return null; }
}

/** 只在同步点刷新仍带旧警告的 B，不因此刷新 Tools 或 A。待同步的成员自改仍沿用原样基线。 */
function needsWarningRefresh(memory: IMemorySnapshot, compacted = false): boolean {
	return memory.opening.length > MEMORY_LIMIT && memory.opening !== memory.known
		&& (compacted || memory.pending === 'user' || memory.notified === memory.known);
}

function replayMemory(memory: IMemorySnapshot, compacted = false): string | null {
	if (memory.opening === memory.known) return null;
	return memory.notified === memory.known || (!compacted && memory.pending === 'member') ? memory.notified : null;
}

function projectMemory(items: readonly MemoryNotice[], baseline: IActive | undefined, text: string | null) {
	const replay = new Map<number, string | null>();
	const current = text !== null && baseline && rememberedMemory(baseline.part) === text ? memoryFact(text) : undefined;
	const legacy = text ? `The following is your latest full memory and supersedes the memory at the start.\n\n${text}`
		: 'Your long-term memory is now empty. This supersedes the memory at the start.';
	let latest: IActive | undefined;
	for (const item of items) {
		const parts = item.notice.parts;
		if (!Array.isArray(parts) || !parts.every(part => isRecord(part) && ['key', 'title', 'text', 'brief', 'value'].every(key => typeof part[key] === 'string'))) continue;
		const keep = current && item.itemId === baseline?.itemId ? parts.findIndex(part => part.key === 'memory' && part.value === current.value
			&& !part.correction && (part.text === current.text || part.text === legacy)) : -1;
		if (keep >= 0) latest = baseline;
		// 兼容旧版已同步全文，原样回放；仅在缺失超限提示时更新对应的记忆段。
		const selected: INoticePart[] = parts.flatMap((part, index) => part.key !== 'memory' ? [part]
			: index !== keep ? [] : [current && text !== null && text.length > MEMORY_LIMIT ? current : part]);
		if (selected.length === parts.length && selected.every((part, index) => part.text === parts[index]!.text)) continue;
		replay.set(item.itemId, selected.length ? renderNotice(selected).text : null);
	}
	return { replay, latest };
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

function fact(key: string, position: Position, title: string, text: string, brief: string, value: unknown, label?: string): IFact {
	return { key, position, title, text, brief, value: JSON.stringify(value), ...(label !== undefined && { label }) };
}

/** 同一个有效状态无论如何进入上下文，正文都由这里生成。 */
function effectiveFact(key: string, state: IState, priorLabel?: string): IFact | undefined {
	const colon = key.indexOf(':');
	const kind = colon < 0 ? key : key.slice(0, colon);
	const id = key.slice(colon + 1);
	const env = state.environment;
	switch (kind) {
		case 'tool':
		case 'skill': {
			const summary = kind === 'tool' ? state.tools.find(([name]) => name === id)?.[1].summary : state.listing.skills.find(([name]) => name === id)?.[1];
			const text = summary === undefined ? `- ${id} is no longer available.` : kind === 'tool'
				? `Available tool:\n- ${id}: ${summary}\nUse more_tools describe to read its definition and more_tools call to run it.`
				: `Available skill:\n- ${id}: ${summary}\nUse read_skill with its name to read the complete skill.`;
			return fact(key, TOOLS, 'Tools and skills', text, `${summary === undefined ? '已停用' : '可用'} ${kind} ${id}`, summary ?? null);
		}
		case 'time': return fact(key, RULES, 'Time awareness', state.timeAware
			? 'Time awareness enabled. The runtime will periodically include the receipt time after the content number. Not every item has a time; the latest timestamp is closest to now. These timestamps tell you when something happened. Unless the user or another member has given a deadline, an old timestamp is not a reason to rush, lower your standard, or finish early.'
			: 'Time awareness disabled. Existing timestamps show when earlier events occurred and do not indicate the current time.',
			state.timeAware ? '开启时间感知' : '关闭时间感知', state.timeAware);
		case 'directory': return fact(key, SETTINGS, 'Environment', `- Working directory: ${env.directory}.`, `工作目录：${env.directory}`, env.directory);
		case 'shell': return fact(key, SETTINGS, 'Environment', `- Shell: ${env.shell.label}; commands use ${env.shell.syntax} syntax.${env.shell.hint ? `\n- ${env.shell.hint}` : ''}`, `Shell：${env.shell.label}`, env.shell);
		case 'os': return fact(key, SETTINGS, 'Environment', `- Operating system: ${env.os}`, `操作系统：${env.os}`, env.os);
		case 'sandbox': return fact(key, SETTINGS, 'Environment', env.hasShell ? describeSandbox(env.sandbox) : '- The shell tool is not available; shell sandbox restrictions do not apply to terminals.',
			env.hasShell ? env.sandbox ? '启用命令沙箱' : '停用命令沙箱' : '命令沙箱不适用', env.hasShell ? env.sandbox : null);
		case 'contact': {
			const contact = state.contacts.find(([memberId]) => memberId === id)?.[1];
			const label = contact ?? priorLabel ?? id;
			const name = label.split(` (${id}, `)[0]!;
			return fact(key, SETTINGS, 'Contacts', `- You ${contact ? 'can' : 'cannot'} message ${label} directly.`,
				contact ? `可与${name}私聊` : `不可与${name}私聊`, contact ?? null, label);
		}
		case 'group': {
			const group = state.groups.find(([groupId]) => groupId === id)?.[1];
			const label = group?.label ?? priorLabel ?? id;
			const text = group ? [`Group chat ${label}`, `- Creator: ${group.members.find(([memberId]) => memberId === group.ownerId)?.[1] ?? group.ownerId}`,
				`- Following: ${group.watching ? 'Yes' : 'No'}`, `- Members: ${group.members.map(([, member]) => member).join(', ')}`].join('\n')
				: `You are not in group chat ${label}.`;
			return fact(key, SETTINGS, 'Contacts', text, group ? `群聊状态：${groupName(label, id)}` : `不在群聊：${groupName(label, id)}`,
				group ? [label, group.ownerId, group.watching, [...group.members].sort()] : null, label);
		}
		default: return undefined;
	}
}

function openingLabel(key: string, state: IState): string | undefined {
	if (key.startsWith('contact:')) return state.contacts.find(([id]) => id === key.slice(8))?.[1];
	if (key.startsWith('group:')) return state.groups.find(([id]) => id === key.slice(6))?.[1].label;
	return undefined;
}

function groupName(label: string, id: string): string {
	const suffix = `" (${id})`;
	return label.startsWith('"') && label.endsWith(suffix) ? label.slice(1, -suffix.length) : label;
}

/** 老快照没有独立标签；只取当时已发给本成员的文本或值，绝不从无权限的成员列表补名。 */
function legacyLabel(part: INoticePart | undefined): string | undefined {
	if (!part || !/^(contact|group):/.test(part.key)) return undefined;
	let value: unknown;
	try { value = JSON.parse(part.value); } catch { return undefined; }
	if (part.key.startsWith('contact:')) return typeof value === 'string' ? value : /^- Can no longer message directly: (.+)$/.exec(part.text)?.[1];
	return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : /^You are no longer in group chat (.+)\.$/.exec(part.text)?.[1];
}

function diff(before: IState, now: IState): IFact[] {
	const facts: IFact[] = [];
	const add = (key: string, label?: string, brief?: string) => {
		const part = effectiveFact(key, now, label)!;
		facts.push(brief ? { ...part, brief } : part);
	};
	for (const [id] of difference(before.tools.map(([name, info]) => [name, info.summary]), now.tools.map(([name, info]) => [name, info.summary]))) add(`tool:${id}`);
	for (const [id] of difference(before.listing.skills, now.listing.skills)) add(`skill:${id}`);
	if (now.timeAware !== before.timeAware) add('time');
	const current = now.environment;
	const old = before.environment;
	if (current.directory !== old.directory) add('directory', undefined, `工作目录改为 ${current.directory}`);
	if (!equal(current.shell, old.shell)) add('shell', undefined, `Shell 改用 ${current.shell.label}`);
	if (current.os !== old.os) add('os');
	if (current.hasShell && (!old.hasShell || current.sandbox !== old.sandbox)) add('sandbox');
	for (const [id, label, previous] of difference(before.contacts, now.contacts)) {
		const name = (label ?? previous ?? id).split(` (${id}, `)[0]!;
		add(`contact:${id}`, previous, label ? `${previous ? '私聊成员信息变更' : '新增可私聊成员'}：${name}` : `不再可私聊：${name}`);
	}
	for (const [id, group, previous] of difference(before.groups, now.groups, sameGroup)) {
		const label = group?.label ?? previous?.label ?? id;
		add(`group:${id}`, label, `${!group ? '退出群聊' : previous ? '群聊状态变更' : '加入群聊'}：${groupName(label, id)}`);
	}
	return facts;
}

function renderNotice(parts: readonly INoticePart[], sync: ReadonlySet<string> = new Set()): IChangeNotice {
	const sections = new Map<string, string[]>();
	for (const part of parts) {
		const lines = sections.get(part.title) ?? [];
		lines.push(part.text);
		sections.set(part.title, lines);
	}
	const titles = [...sections];
	const text = titles.length === 1 ? `Runtime update | ${titles[0]![0]}\n${titles[0]![1].join('\n')}`
		: ['Runtime update', ...titles.map(([title, lines]) => `## ${title}\n${lines.join('\n')}`)].join('\n\n');
	const briefs = (selected: readonly INoticePart[]) => [...new Set(selected.map(part => part.brief))].join('；');
	const normal = briefs(parts.filter(part => !sync.has(part.key)));
	const restored = briefs(parts.filter(part => sync.has(part.key)));
	return { text, brief: [normal, restored && `整理后同步：${restored}`].filter(Boolean).join('；'), parts };
}

function synchronizedBrief(part: INoticePart, tools: Tools): string {
	if (part.key.startsWith('tool:')) {
		const id = part.key.slice(5);
		const label = tools.get(id)?.label;
		return `工具 ${label ? `${label}（${id}）` : id}${part.value === 'null' ? '不可用' : '可用'}`;
	}
	if (part.key.startsWith('skill:')) return `技能 ${part.key.slice(6)}${part.value === 'null' ? '不可用' : '可用'}`;
	if (part.key === 'time') return `时间感知已${part.value === 'true' ? '开启' : '关闭'}`;
	if (part.key === 'sandbox' && part.value !== 'null') return `命令沙箱已${part.value === 'true' ? '启用' : '停用'}`;
	return part.brief;
}

function sameFact(left: INoticePart, right: INoticePart): boolean {
	if (left.value !== right.value) return false;
	if (left.key === 'sandbox' || left.key.startsWith('terminal:')) return left.text === right.text;
	if (left.value === 'null' && (left.key.startsWith('contact:') || left.key.startsWith('group:'))) {
		return (left.label ?? legacyLabel(left) ?? left.key.split(':')[1]) === right.label;
	}
	return true;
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
		&& (value.label === undefined || text(value.label)) && (value.correction === undefined || typeof value.correction === 'boolean');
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
