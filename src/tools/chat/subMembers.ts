import { readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import { forbidden, invalid, notFound } from '../../common/errors.ts';
import { memberDescriptionProblem } from '../../common/names.ts';
import type { Database } from '../../database/database.ts';
import { DEFINITION_FILE, parseDefinition, ruleNames, type IMemberDefinition, type MemberRuleDefinition } from '../../members/definition.ts';
import { PendingFileOperationError, type MemberFileOperations } from '../../members/fileOperations.ts';
import type { MemberFolders, IMemberFiles } from '../../members/folders.ts';
import { suggestMemberName } from '../../members/memberNames.ts';
import type { MemberPage } from '../../members/memberPage.ts';
import type { IMember, Members } from '../../members/members.ts';
import type { Workspaces } from '../../members/workspaces.ts';
import { REASONING_LEVELS } from '../../models/compaction.ts';
import { isModelRef, sameModel, type IModelRef, type ModelConfig } from '../../models/config.ts';
import type { Skills } from '../../skills/skills.ts';
import type { ITool, IToolExecutionCheck, IToolInfo, ToolPolicy, Tools } from '../tools.ts';

export const SUB_MEMBERS = 'sub_members';
const EXCLUDED_TOOLS = new Set([SUB_MEMBERS, 'manage_group']);
const ACTIONS = ['catalog', 'list', 'get', 'create', 'update', 'delete'] as const;
const EDITABLE = ['description', 'prompt', 'subdirectory', 'tools', 'skills', 'model', 'reasoning'] as const;
const REASONING_VALUES = [...REASONING_LEVELS, null] as const;
const STRICTNESS: Record<ToolPolicy, number> = { allow: 0, auto: 1, ask: 2 };
type Action = typeof ACTIONS[number];

interface ISubMembers {
	readonly db: Database;
	readonly members: Members;
	readonly memberPage: MemberPage;
	readonly folders: () => MemberFolders;
	readonly fileOperations: MemberFileOperations;
	readonly workspaces: Workspaces;
	readonly tools: () => Tools;
	readonly skills: Skills;
	readonly models: ModelConfig;
}

interface IAllocation {
	readonly tools: ReadonlyMap<string, { owner: IToolInfo; defaults: IToolInfo }>;
	readonly skills: ReadonlyMap<string, { description: string; owner: boolean; defaults: boolean }>;
}

interface IArguments {
	readonly action: Action;
	readonly member_id?: string;
	readonly description?: string;
	readonly prompt?: string;
	readonly subdirectory?: string;
	readonly tools?: string[];
	readonly skills?: string[];
	readonly model?: IModelRef;
	readonly reasoning?: typeof REASONING_VALUES[number];
}

export function createSubMembersTool(deps: ISubMembers): ITool {
	const { db, members, memberPage, folders, fileOperations, workspaces, skills, models } = deps;
	const approvedDefaults = new WeakMap<IToolExecutionCheck, IModelRef>();
	const modelFor = (args: IArguments): IModelRef | undefined => {
		if (args.model === undefined && args.action !== 'create') return undefined;
		const catalog = models.subMemberModels();
		if (args.model) {
			if (!catalog.models.some(entry => sameModel(entry, args.model))) {
				throw invalid('Cannot assign this model. Choose an assignable model from catalog or ask the user to check Settings → Models.');
			}
			return args.model;
		}
		if (catalog.default_model) return catalog.default_model;
		throw invalid(catalog.models.length > 0
			? 'No default model for new subordinates. Specify a model from catalog or ask the user to set the default in Settings → Models.'
			: 'No assignable model is available. Ask the user to enable member allocation for a usable model in Settings → Models.');
	};
	const requireOwner = (ownerId: string, targetId: string) => {
		const owned = db.get(`SELECT 1 FROM members WHERE member_id = ? AND created_by_member_id = ? AND purged_at IS NULL`, targetId, ownerId);
		if (!owned || ownerId === targetId) throw notFound(`No subordinate member with ID ${targetId}.`);
		fileOperations.assertReady(targetId);
		return members.requireIncludingDeleted(targetId);
	};
	const requireEnabled = (ownerId: string) => {
		const owner = members.requireAi(ownerId);
		fileOperations.assertReady(ownerId);
		const tools = deps.tools();
		const tool = tools.get(SUB_MEMBERS);
		if (!tool || !tools.enabled(ownerId, tool)) throw forbidden(`Tool not enabled for you: ${SUB_MEMBERS}`);
		return owner;
	};
	const definitionOf = (member: IMember) => {
		const text = member.deleted ? members.backup(member.memberId).definitionJson : fileOperations.read(member.name, DEFINITION_FILE);
		const parsed = text === null ? undefined : parseDefinition(text);
		if (!parsed?.definition) throw invalid(`Member configuration is unavailable or invalid for ${member.name}.`);
		return parsed.definition;
	};
	const allocationFor = (owner: IMember): IAllocation => {
		const registry = deps.tools();
		const byOwner = new Map(registry.list(owner.memberId).map(tool => [tool.name, tool]));
		const tools = registry.list().flatMap(defaults => {
			const actual = byOwner.get(defaults.name)!;
			return defaults.configurable && !EXCLUDED_TOOLS.has(defaults.name) && (actual.enabled || defaults.enabled)
				? [[defaults.name, { owner: actual, defaults }] as const] : [];
		});
		return {
			tools: new Map(tools),
			skills: new Map(skills.snapshot().skills.flatMap(skill => {
				const enabled = owner.skills.includes(skill.name);
				return enabled || skill.defaultEnabled ? [[skill.name, { description: skill.description, owner: enabled, defaults: skill.defaultEnabled }] as const] : [];
			})),
		};
	};
	const status = (member: IMember) => ({ member_id: member.memberId, name: member.name, description: member.description,
		status: member.deleted ? 'deleted' : member.paused ? 'paused' : 'active' });
	const describe = (member: IMember) => ({
		...status(member), prompt: member.prompt, working_directory: member.workingDirectory ?? member.defaultWorkingDirectory,
		tools: deps.tools().list(member.memberId).filter(tool => tool.configurable && tool.enabled)
			.map(tool => ({ name: tool.name, ...(tool.policies.length > 0 && { policy: tool.policy }) })),
		skills: member.skills,
		model: member.model,
		reasoning: member.reasoningEffort,
		effective_reasoning: member.reasoningEffort ?? models.defaultReasoning() ?? null,
	});
	const validate = (ownerId: string, raw: Record<string, unknown>) => {
		const args = readArguments(raw);
		if (args.description !== undefined) {
			const problem = memberDescriptionProblem(args.description.trim());
			if (problem) throw invalid(`description：${problem}。请将备注精简为一行，详细职责写入 prompt。`);
		}
		const owner = requireEnabled(ownerId);
		const target = args.member_id === undefined ? undefined : requireOwner(ownerId, args.member_id);
		if (target?.deleted && args.action !== 'get') throw invalid(`Member ${target.name} is deleted.`);
		if (args.tools || args.skills) {
			const allocation = allocationFor(owner);
			checkList(args.tools, allocation.tools, 'tools');
			checkList(args.skills, allocation.skills, 'skills');
		}
		return { args, owner, target, model: modelFor(args) };
	};
	const directoryFor = (owner: IMember, args: IArguments) => args.action === 'create' || args.subdirectory !== undefined
		? resolveDirectory(workspaces.directory(owner.memberId), args.subdirectory) : undefined;
	return {
		name: SUB_MEMBERS,
		label: '管理下属成员',
		description: [
			'Create AI members with runtime-assigned names and IDs and manage only those you created directly.',
			'',
			"After creation, use the name and member_id returned by create. Do not choose or preassign names or redefine a member's identity.",
			'The runtime records who created each member, enables two-way direct messaging, and sets tool approval policies. Each member has independent memory and context, with no inheritance from its creator.',
			'Use catalog to see assignable tools and skills, including new-member defaults you do not have. sub_members and manage_group cannot be assigned.',
			'Catalog also lists models authorized for assignment and default_model for new subordinates. If no default is set, choose an authorized model explicitly. A new subordinate stores its model, rather than following later changes to the default.',
			'Get, create, and update return model and reasoning as configured (null if unspecified), and effective_reasoning including the current global default (null if left to the provider).',
			'Use description to summarize the role and prompt to set long-term responsibilities, area of expertise, and working style. Send temporary assignments with send_message.',
		].join('\n'),
		progressive: true, defaultPolicy: 'ask', enabledByDefault: false,
		parameters: {
			type: 'object', additionalProperties: false, required: ['action'], properties: {
				action: { type: 'string', enum: ACTIONS, description: 'catalog, list, get, create, update, or delete (soft delete)' },
				member_id: { type: 'string', description: 'Required for get, update, and delete. Use the actual member_id returned by create.' },
				description: { type: 'string', description: "A brief, single-line summary of the member's responsibilities. Maximum 120 weighted units (printable ASCII: 1 each, others: 4 each; up to 30 Chinese characters). Put detailed responsibilities in prompt. Do not use this as a name." },
				prompt: { type: 'string', description: "Long-term responsibilities, area of expertise, and working style for create or update. The runtime supplies the member's name, ID, and identity. Do not name the member or redefine its identity here. Send temporary assignments with send_message." },
				subdirectory: { type: 'string', description: "Use . for your current working directory or give a relative path to an existing subdirectory. Omit to use your current working directory on create or keep the member's directory on update." },
				tools: { type: 'array', items: { type: 'string' }, description: 'Tool or group names from catalog. On create, [] assigns no configurable tools. On update, replace the catalog-listed portion only. [] clears that portion and preserves existing tools outside catalog. Passing any name outside catalog rejects the whole call, even if already enabled.' },
				skills: { type: 'array', items: { type: 'string' }, description: 'Skill names from catalog. On create, [] assigns no skills. On update, replace the catalog-listed portion only. [] clears that portion and preserves existing skills outside catalog. Passing any name outside catalog rejects the whole call, even if already enabled.' },
				model: { type: 'object', additionalProperties: false, required: ['provider', 'model'], properties: {
					provider: { type: 'string', description: 'Provider ID from catalog.' },
					model: { type: 'string', description: 'Exact model name from catalog.' },
				}, description: 'Authorized model for create or update. Omit to use the subordinate default on create or keep the current model on update.' },
				reasoning: { type: ['string', 'null'], enum: REASONING_VALUES, description: 'Set reasoning effort or pass null to follow the global default. Omit on create to follow the global default; omit on update to keep the current setting.' },
			},
		},
		returns: 'any',
		format: value => JSON.stringify(value, null, 2),
		refuseReason(context, raw) { validate(context.memberId, raw); return undefined; },
		async captureExecution(context, raw) {
			const { args, owner, model } = validate(context.memberId, raw);
			const directory = directoryFor(owner, args);
			if (directory === undefined) return undefined;
			const check = { protectedReasons: [], verify: async () => {
				const { owner } = validate(context.memberId, raw);
				if (directory !== directoryFor(owner, args)) throw invalid('The working directory changed while this call was awaiting approval.');
			} };
			if (args.action === 'create' && !args.model && model) approvedDefaults.set(check, model);
			return check;
		},
		execute(context, raw) {
			context.signal.throwIfAborted();
			const { args, owner, target, model } = validate(context.memberId, raw);
			const approvedDefault = context.executionCheck && approvedDefaults.get(context.executionCheck);
			if (approvedDefault && !sameModel(model, approvedDefault)) {
				throw invalid('The default model for new subordinates changed while this call was awaiting approval. Check catalog and retry.');
			}
			const registry = deps.tools();
			const manager = folders();
			switch (args.action) {
				case 'catalog': {
					const scope = allocationFor(owner);
					return {
						...models.subMemberModels(),
						tools: [...scope.tools].map(([name, { owner, defaults }]) => ({ name, description: defaults.description.split('\n')[0], enabled_by_default: owner.enabled && defaults.enabled })),
						skills: [...scope.skills].map(([name, skill]) => ({ name, description: skill.description, enabled_by_default: skill.owner && skill.defaults })),
					};
				}
				case 'list': return db.all<{ member_id: string }>('SELECT member_id FROM members WHERE created_by_member_id = ? AND purged_at IS NULL ORDER BY created_at, member_id', owner.memberId)
					.map(({ member_id }) => status(members.requireIncludingDeleted(member_id)));
				case 'get': return describe(target!);
				case 'delete': manager.remove(target!.memberId); return { ...status(target!), status: 'deleted' };
				case 'update':
				case 'create': {
					const scope = allocationFor(owner);
					const previous = target ? definitionOf(target) : {};
					const oldTools = target ? registry.list(target.memberId) : [];
					const currentTools = previous.tools ?? oldTools.filter(tool => tool.configurable && tool.enabled).map(tool => tool.name);
					const currentSkills = previous.skills ?? target?.skills ?? [];
					const nextTools = assign(args.tools, currentTools, scope.tools, !target,
						item => item.owner.enabled && item.defaults.enabled);
					const nextSkills = assign(args.skills, currentSkills, scope.skills, !target, item => item.owner && item.defaults);
					const workingDirectory = directoryFor(owner, args);
					const definition: IMemberDefinition = { ...previous,
						...(args.description !== undefined && { description: args.description }),
						...(workingDirectory !== undefined && { workingDirectory }),
						...(nextTools !== undefined && { tools: nextTools }),
						...(nextSkills !== undefined && { skills: nextSkills }),
						...(model && { model: { provider: model.provider, name: model.model } }),
						...(args.reasoning !== undefined && { reasoning: args.reasoning ?? undefined }),
					};
					const files: IMemberFiles = { ...(Object.keys(args).some(key => key !== 'prompt' && EDITABLE.includes(key as typeof EDITABLE[number])) || !target ? { definition } : {}), prompt: args.prompt };
					const pin = (member: IMember) => {
						for (const name of nextTools ?? []) {
							const entry = scope.tools.get(name);
							if (!entry?.defaults.policies.length) continue;
							const { owner, defaults } = entry;
							const old = oldTools.find(tool => tool.name === name);
							if (old?.enabled) continue;
							const candidates = [defaults.policy, ...(owner.enabled ? [owner.policy] : []), ...(old ? [old.policy] : [])];
							const policy = candidates.filter(policy => defaults.policies.includes(policy)).sort((a, b) => STRICTNESS[b] - STRICTNESS[a])[0]!;
							registry.setPolicy(member.memberId, name, policy);
						}
					};
					let changed: IMember;
					if (target) {
						changed = manager.applyFiles('sub_member_update', [{ memberId: target.memberId, files }], ([member]) => pin(member!))[0]!;
					} else {
						const occupied = [...members.list().filter(member => !member.purged).map(member => member.name), ...readdirSync(manager.directory)];
						for (;;) {
							const name = suggestMemberName(occupied);
							if (!name) throw invalid('No available member name.');
							try {
								const currentOwner = definitionOf(owner);
								changed = manager.applyFiles('sub_member_create', [
									{ name, creatorId: owner.memberId, files: { ...files, definition: { ...definition, directMessage: { allow: [owner.name] } } } },
									{ memberId: owner.memberId, files: { definition: { ...currentOwner, directMessage: allowContact(currentOwner.directMessage, name) } } },
								], ([child]) => {
									pin(child!);
									if (!members.canDirectMessage(members.requireAi(owner.memberId), members.requireAi(child!.memberId))) throw invalid('Private messaging could not be established.');
									memberPage.placeNewSubordinate(child!.memberId, owner.memberId);
								})[0]!;
								break;
							} catch (error) {
								if (error instanceof PendingFileOperationError || (!members.findByName(name)
									&& !readdirSync(manager.directory).some(entry => entry.toLowerCase() === name.toLowerCase()))) throw error;
								occupied.push(name);
							}
						}
					}
					const warnings = manager.snapshot().folders.find(folder => folder.memberId === changed.memberId)?.issues
						.filter(issue => !issue.startsWith('已忽略未知字段 ')) ?? [];
					return { ...describe(members.requireAi(changed!.memberId)), warnings };
				}
			}
		},
	};
}

function readArguments(raw: Record<string, unknown>): IArguments {
	const action = raw['action'] as Action;
	if (!ACTIONS.includes(action)) throw invalid('Invalid sub_members action.');
	const hasTarget = action === 'get' || action === 'update' || action === 'delete';
	const editable = action === 'create' || action === 'update';
	for (const key of Object.keys(raw)) {
		if (key !== 'action' && !(hasTarget && key === 'member_id') && !(editable && EDITABLE.includes(key as typeof EDITABLE[number]))) {
			throw invalid(`Parameter ${key} is not allowed for ${action}.`);
		}
	}
	if (hasTarget && (typeof raw['member_id'] !== 'string' || !raw['member_id'].trim())) throw invalid('member_id is required.');
	if (action === 'update' && !EDITABLE.some(key => key in raw)) throw invalid('Specify at least one field to update.');
	for (const key of ['description', 'prompt', 'subdirectory']) {
		if (key in raw && typeof raw[key] !== 'string') throw invalid(`${key} must be a string.`);
	}
	for (const key of ['tools', 'skills']) {
		const value = raw[key];
		if (key in raw && (!Array.isArray(value) || !value.every(name => typeof name === 'string' && name.length > 0))) throw invalid(`${key} must be an array of names.`);
	}
	if ('model' in raw && !isModelRef(raw['model'])) throw invalid('model must contain exactly a non-empty provider ID and model name: { provider, model }.');
	if ('reasoning' in raw && !(REASONING_VALUES as readonly unknown[]).includes(raw['reasoning'])) {
		throw invalid(`reasoning must be one of: ${REASONING_LEVELS.join(', ')}, or null to follow the global default.`);
	}
	return raw as unknown as IArguments;
}

function checkList<T>(names: readonly string[] | undefined, allowed: ReadonlyMap<string, T>, label: string): void {
	const unknown = names?.find(name => !allowed.has(name));
	if (unknown !== undefined) throw invalid(`Cannot assign ${label}: ${unknown}.`);
}

function assign<T>(names: readonly string[] | undefined, current: readonly string[], allowed: ReadonlyMap<string, T>, creating: boolean,
	defaultEnabled: (item: T) => boolean): readonly string[] | undefined {
	if (names === undefined) return creating ? [...allowed].filter(([, item]) => defaultEnabled(item)).map(([name]) => name) : undefined;
	return [...new Set([...current.filter(name => !allowed.has(name)), ...names])];
}

function resolveDirectory(directory: string, subdirectory: string | undefined): string {
	try {
		if (subdirectory !== undefined && (!subdirectory.trim() || isAbsolute(subdirectory) || win32.isAbsolute(subdirectory) || /^[a-z]:/i.test(subdirectory))) {
			throw new Error('subdirectory must be relative');
		}
		const root = realpathSync.native(directory);
		const lexical = resolve(root, subdirectory ?? '.');
		const inside = (target: string) => {
			const path = relative(root, target);
			return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
		};
		if (!inside(lexical)) throw new Error('subdirectory is outside the working directory');
		const target = realpathSync.native(lexical);
		if (!inside(target) || !statSync(target).isDirectory()) throw new Error('subdirectory is outside the working directory or is not a directory');
		return target;
	} catch (error) {
		throw invalid(`Cannot resolve the working subdirectory: ${error instanceof Error ? error.message : String(error)}.`);
	}
}

function allowContact(rule: MemberRuleDefinition = 'none', name: string): MemberRuleDefinition {
	if (rule === 'all') return rule;
	if (rule === 'none') return { allow: [name] };
	const names = ruleNames(rule).filter(entry => entry.toLowerCase() !== name.toLowerCase());
	return 'allow' in rule ? { allow: [...names, name] } : { deny: names };
}
