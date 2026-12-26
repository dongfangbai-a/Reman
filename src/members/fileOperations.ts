import type { RuntimeLog } from '../common/runtimeLog.ts';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage, RuntimeError } from '../common/errors.ts';
import { assertMemberName } from '../common/names.ts';
import type { EventHub } from '../common/events.ts';
import type { Database } from '../database/database.ts';
import { DEFINITION_FILE, MEMORY_FILE, PROMPT_FILE } from './definition.ts';

const STAGING = '.pending-file-operations';
const FILES = [DEFINITION_FILE, PROMPT_FILE, MEMORY_FILE] as const;

type MemberFile = typeof FILES[number];
interface IFileChange {
	readonly file: MemberFile;
	readonly before: string | null;
	readonly after: string | null;
}

export interface IMemberFileChanges {
	readonly memberId: string;
	readonly name: string;
	readonly createDirectory?: boolean;
	readonly files: readonly IFileChange[];
}

interface IOperationRow { readonly operation_id: string; readonly payload: string }

export class PendingFileOperationError extends RuntimeError {
	readonly operationId: string;

	constructor(operationId: string, error: unknown) {
		super('pending_file_operation', `文件操作 ${operationId} 已提交，等待核对：${errorMessage(error)}`, 409);
		this.operationId = operationId;
	}
}

/** SQLite 保存文件修改的前后值，重启后只继续仍与前值一致的目标。 */
export class MemberFileOperations {
	private readonly staging: string;
	private readonly directory: string;
	private readonly db: Database;
	private readonly events: EventHub;
	private readonly log: RuntimeLog | undefined;
	private readonly blocked = new Map<string, Set<string>>();
	private readonly preparing = new Map<string, Set<MemberFile>>();

	constructor(directory: string, db: Database, events: EventHub, log?: RuntimeLog) {
		this.directory = directory;
		this.db = db;
		this.events = events;
		this.log = log;
		this.staging = join(directory, STAGING);
	}

	isBlocked(memberId: string): boolean {
		return this.blocked.has(memberId);
	}

	isBlockedName(name: string): boolean {
		if (this.blocked.size === 0) return false;
		const member = this.db.get<{ member_id: string }>('SELECT member_id FROM members WHERE name = ? AND purged_at IS NULL', name);
		return member !== undefined && this.blocked.has(member.member_id);
	}

	assertReady(memberId: string): void {
		const operationId = this.blocked.get(memberId)?.values().next().value;
		if (operationId) throw new PendingFileOperationError(operationId, '该成员有尚未完成的文件操作');
	}

	read(name: string, file: MemberFile): string | null {
		return this.readInMemberDirectory(name, file) ?? null;
	}

	/** undefined 表示成员目录缺失，null 表示目录存在但文件缺失。 */
	readInMemberDirectory(name: string, file: MemberFile): string | null | undefined {
		const folder = join(this.directory, name);
		if (!directoryExists(folder)) return undefined;
		const value = readFile(join(folder, file));
		return value === null && !directoryExists(folder) ? undefined : value;
	}

	apply<T>(kind: string, targets: readonly IMemberFileChanges[], commit: () => T): T {
		const changes = [...targets].sort((a, b) => a.memberId.localeCompare(b.memberId));
		const ids = changes.map(change => change.memberId);
		for (const id of ids) this.assertReady(id);
		const operationId = [randomUUID(), ...ids].join('.');
		validateTargets(operationId, changes);
		const reservations = changes.map(change => ({
			id: change.memberId,
			files: change.createDirectory ? FILES : change.files.map(file => file.file),
		}));
		for (const { id, files } of reservations) {
			if (files.some(file => this.preparing.get(id)?.has(file))) throw new RuntimeError('file_operation_in_progress', '该成员的文件正在提交', 409);
		}
		if (changes.every(change => !change.createDirectory && change.files.every(file => file.before === file.after))) return this.db.transaction(commit);
		const staging = join(this.staging, operationId);
		return this.db.transaction(() => {
			try {
				this.stage(staging, changes);
			} catch (error) {
				rmSync(staging, { recursive: true, force: true });
				throw error;
			}
			for (const { id, files } of reservations) {
				const pending = this.preparing.get(id) ?? new Set<MemberFile>();
				for (const file of files) pending.add(file);
				this.preparing.set(id, pending);
			}
			const release = () => {
				for (const { id, files } of reservations) {
					const pending = this.preparing.get(id)!;
					for (const file of files) pending.delete(file);
					if (pending.size === 0) this.preparing.delete(id);
				}
			};
			this.db.afterCommit(() => {
				release();
				for (const id of ids) this.block(id, operationId);
				this.finish(operationId, changes);
			}, () => {
				release();
				rmSync(staging, { recursive: true, force: true });
			});
			const result = commit();
			this.db.run('INSERT INTO pending_file_operations (operation_id, kind, payload, created_at) VALUES (?, ?, ?, ?)',
				operationId, kind, JSON.stringify(changes), Date.now());
			return result;
		});
	}

	/** 在扫描成员文件之前重放，无法核对的成员仍保持隔离。 */
	recover(): void {
		if (this.db.inTransaction) throw new Error('文件恢复需要在数据库事务之外运行');
		const pending = this.db.all<IOperationRow>('SELECT operation_id, payload FROM pending_file_operations ORDER BY created_at, rowid');
		for (const row of pending) {
			for (const id of operationMembers(row.operation_id)) this.block(id, row.operation_id);
		}
		for (const row of pending) {
			try {
				const targets: unknown = JSON.parse(row.payload);
				validateTargets(row.operation_id, targets);
				this.finish(row.operation_id, targets);
				for (const target of targets) this.events.emit({ type: 'member.changed', memberId: target.memberId });
			} catch (error) {
				if (this.log) this.log.write('files.operation.failed', { operationId: row.operation_id });
				else console.warn(`恢复成员文件操作 ${row.operation_id} 失败：${errorMessage(error)}`);
			}
		}
		try {
			if (!directoryExists(this.staging)) return;
			const recorded = new Set(pending.map(row => row.operation_id));
			for (const name of readdirSync(this.staging)) {
				if (operationMembers(name).length > 0 && !recorded.has(name)) rmSync(join(this.staging, name), { recursive: true, force: true });
			}
		} catch (error) {
			if (this.log) this.log.write('files.staging.cleanup_failed');
			else console.warn(`清理暂存目录失败：${errorMessage(error)}`);
		}
	}

	private block(memberId: string, operationId: string): void {
		const operations = this.blocked.get(memberId) ?? new Set<string>();
		operations.add(operationId);
		this.blocked.set(memberId, operations);
	}

	private stage(staging: string, changes: readonly IMemberFileChanges[]): void {
		mkdirSync(this.directory, { recursive: true });
		if (!directoryExists(this.staging)) mkdirSync(this.staging);
		mkdirSync(staging);
		for (const target of changes) {
			const folder = join(this.directory, target.name);
			if (target.createDirectory ? directoryExists(folder) : !directoryExists(folder)) throw new Error(`成员目录状态已变：${target.name}`);
			const staged = join(staging, target.memberId);
			mkdirSync(staged);
			for (const file of target.files) {
				if (this.read(target.name, file.file) !== file.before) throw new Error(`文件已修改：${target.name}/${file.file}`);
				if (file.after !== null && (target.createDirectory || file.before !== file.after)) {
					writeFileSync(join(staged, file.file), file.after, { encoding: 'utf8', flag: 'wx' });
				}
			}
		}
	}

	private finish(operationId: string, targets: readonly IMemberFileChanges[]): void {
		const staging = join(this.staging, operationId);
		try {
			// 先核对每一方的归属和文件；发现冲突时不覆盖用户的内容。
			for (const target of targets) this.checkTarget(staging, target);
			for (const target of targets) this.replaceTarget(staging, target);
			for (const target of targets) {
				if (!directoryExists(join(this.directory, target.name))) throw new Error(`成员目录不存在：${target.name}`);
				for (const file of target.files) {
					if (this.read(target.name, file.file) !== file.after) throw new Error(`无法确认文件已落地：${target.name}/${file.file}`);
				}
			}
			rmSync(staging, { recursive: true, force: true });
			this.db.run('DELETE FROM pending_file_operations WHERE operation_id = ?', operationId);
			for (const { memberId } of targets) {
				const operations = this.blocked.get(memberId);
				operations?.delete(operationId);
				if (operations?.size === 0) this.blocked.delete(memberId);
			}
		} catch (error) {
			this.log?.write('files.operation.failed', { operationId });
			throw new PendingFileOperationError(operationId, error);
		}
	}

	private checkTarget(staging: string, target: IMemberFileChanges): void {
		const member = this.db.get<{ name: string; type: string; purged_at: number | null }>('SELECT name, type, purged_at FROM members WHERE member_id = ?', target.memberId);
		if (member?.type !== 'ai' || member.purged_at !== null || member.name !== target.name) throw new Error(`成员目录归属已变：${target.memberId}`);
		const present = directoryExists(join(this.directory, target.name));
		const staged = join(staging, target.memberId);
		const hasStaged = directoryExists(this.staging) && directoryExists(staging) && directoryExists(staged);
		if (target.createDirectory && present && hasStaged) throw new Error(`成员目录已存在：${target.name}`);
		if (!target.createDirectory && !present) throw new Error(`成员目录不存在：${target.name}`);
		for (const file of target.files) {
			const value = this.read(target.name, file.file);
			if (value === file.after) continue;
			if (value !== file.before || (target.createDirectory && present)) throw new Error(`文件已修改：${target.name}/${file.file}`);
			if (file.after !== null && (!hasStaged || readFile(join(staged, file.file)) !== file.after)) throw new Error(`暂存文件缺失或已修改：${target.name}/${file.file}`);
		}
	}

	private replaceTarget(staging: string, target: IMemberFileChanges): void {
		this.checkTarget(staging, target);
		const folder = join(this.directory, target.name);
		const staged = join(staging, target.memberId);
		if (target.createDirectory) {
			if (!directoryExists(folder)) renameSync(staged, folder);
			return;
		}
		for (const file of target.files) {
			const path = join(folder, file.file);
			const value = this.read(target.name, file.file);
			if (value === file.after) continue;
			if (value !== file.before) throw new Error(`文件已修改：${target.name}/${file.file}`);
			if (file.after === null) rmSync(path, { force: true });
			else renameSync(join(staged, file.file), path);
		}
	}
}

function operationMembers(id: string): string[] {
	if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\.M_[A-Z0-9]+)+$/.test(id)) return [];
	return id.split('.').slice(1);
}

function validateTargets(id: string, value: unknown): asserts value is readonly IMemberFileChanges[] {
	const ids = operationMembers(id);
	if (!Array.isArray(value) || ids.length === 0 || ids.length !== value.length || new Set(ids).size !== ids.length) throw new Error('文件操作成员无效');
	const names = new Set<string>();
	for (const [index, target] of value.entries()) {
		if (!target || target.memberId !== ids[index] || typeof target.name !== 'string' || !Array.isArray(target.files)
			|| (target.createDirectory !== undefined && typeof target.createDirectory !== 'boolean')) throw new Error('文件操作目标无效');
		assertMemberName(target.name);
		const name = target.name.toLowerCase();
		if (names.has(name)) throw new Error('文件操作目录重复');
		names.add(name);
		const files = new Set<string>();
		for (const file of target.files) {
			if (!file || !FILES.includes(file.file) || files.has(file.file)
				|| (file.before !== null && typeof file.before !== 'string') || (file.after !== null && typeof file.after !== 'string')
				|| (target.createDirectory && file.before !== null)) throw new Error('文件操作内容无效');
			files.add(file.file);
		}
		if (target.createDirectory && !target.files.some((file: IFileChange) => file.file === DEFINITION_FILE && file.after !== null)) throw new Error('新目录缺少成员配置');
	}
}

function directoryExists(path: string): boolean {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return false;
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`目标不是实际目录：${path}`);
	return true;
}

function readFile(path: string): string | null {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return null;
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`目标不是普通文件：${path}`);
	return readFileSync(path, 'utf8');
}
