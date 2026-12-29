import type { EventHub } from '../common/events.ts';
import { errorMessage, invalid, notFound } from '../common/errors.ts';
import type { Database } from '../database/database.ts';
import { MEMORY_FILE } from './definition.ts';
import type { MemberFileOperations } from './fileOperations.ts';
import type { Members } from './members.ts';

export const MEMORY_UPDATE_FAILED = 'The memory update failed. ';
export const LATEST_MEMORY = ' Here is the latest full memory:';

/** 记忆的上限（字符）。用工具修改时，改完超过它并且变长了就不改。 */
export const MEMORY_LIMIT = 3000;
/** 压缩时可以暂时超过上限，但不能超过这个兜底。 */
export const MEMORY_HARD_LIMIT = 6000;

export type MemoryOperation =
	| { readonly op: 'add'; readonly text: string }
	| { readonly op: 'replace'; readonly oldText: string; readonly newText: string };

export type MemorySource = 'user' | 'member' | 'compaction';

export interface IMemorySnapshot {
	readonly opening: string;
	readonly known: string;
	readonly pending: MemorySource | null;
	/** 最近同步到追加通知的基线；成员自改待同步时保留，外部覆盖或回到开头时失效。 */
	readonly notified: string | null;
}

/** 文件保存当前记忆，成员行保存恢复备份，快照单独跟踪模型所见。 */
export class Memories {
	private readonly writes = new Map<string, string>();

	private readonly db: Database;
	private readonly members: Members;
	private readonly events: EventHub;
	private readonly files: MemberFileOperations;

	constructor(db: Database, members: Members, events: EventHub, files: MemberFileOperations) {
		this.db = db;
		this.members = members;
		this.events = events;
		this.files = files;
	}

	stored(memberId: string): IMemorySnapshot | undefined {
		const saved = this.db.get<IMemorySnapshot>('SELECT opening, known, pending, notified FROM memory_snapshots WHERE member_id = ?', memberId);
		if (saved && typeof saved.opening === 'string' && typeof saved.known === 'string'
			&& (saved.notified === null || typeof saved.notified === 'string')
			&& (saved.pending === null || ['user', 'member', 'compaction'].includes(saved.pending))) return saved;
		return undefined;
	}

	observe(memberId: string): { readonly snapshot: IMemorySnapshot; readonly fileValue: string | undefined } {
		const saved = this.stored(memberId);
		const fileValue = this.readCurrentFile(memberId);
		const snapshot = fileValue === undefined
			? saved ?? memoryState(undefined, this.members.backup(memberId).memory)
			: memoryState(saved, fileValue);
		return { snapshot, fileValue };
	}

	persist(memberId: string, next: IMemorySnapshot): void {
		this.db.run(`INSERT INTO memory_snapshots (member_id, opening, known, pending, notified) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(member_id) DO UPDATE SET opening = excluded.opening, known = excluded.known, pending = excluded.pending, notified = excluded.notified
			WHERE opening IS NOT excluded.opening OR known IS NOT excluded.known OR pending IS NOT excluded.pending OR notified IS NOT excluded.notified`,
		memberId, next.opening, next.known, next.pending, next.notified);
	}

	/** 读取失败或成员目录缺失时保留已提交的记忆。 */
	read(memberId: string): string {
		return this.readCurrentFile(memberId) ?? this.stored(memberId)?.known ?? this.members.backup(memberId).memory;
	}

	/** 事务内优先读取本次暂存值。undefined 表示未取得可信的文件内容。 */
	private readCurrentFile(memberId: string): string | undefined {
		const staged = this.writes.get(memberId);
		if (staged !== undefined) return staged;
		const member = this.members.requireAi(memberId);
		if (this.files.isBlocked(memberId)) return undefined;
		try {
			const value = this.files.readInMemberDirectory(member.name, MEMORY_FILE);
			return value === undefined ? undefined : normalize(value ?? '');
		} catch (error) {
			console.warn(`读取成员「${member.name}」的记忆失败：${errorMessage(error)}`);
			return undefined;
		}
	}

	/** 空内容删除文件；SQLite 提交后完成文件替换才发布事件。 */
	write(memberId: string, content: string, source: MemorySource | boolean): void {
		this.files.assertReady(memberId);
		const member = this.members.requireAi(memberId);
		const before = this.files.readInMemberDirectory(member.name, MEMORY_FILE);
		if (before === undefined) throw notFound(`成员文件夹「${member.name}」不存在`);
		const previous = normalize(before ?? '');
		const text = normalize(content);
		const saved = this.stored(memberId);
		const current = memoryState(saved, previous);
		const pending = source === true ? 'user' : source === false ? 'member' : source;
		this.files.apply(pending === 'compaction' ? 'compaction_memory' : 'memory', [{
			memberId, name: member.name, files: [{ file: MEMORY_FILE, before, after: text ? `${text}\n` : null }],
		}], () => {
			this.writes.set(memberId, text);
			const clear = () => { this.writes.delete(memberId); };
			this.db.afterCommit(clear, clear);
			this.members.saveMemory(memberId, text);
			if (text !== previous || (saved && current !== saved)) {
				const source = current.pending === 'user' ? 'user' : pending;
				this.persist(memberId, memoryState(current, text, source));
			}
			this.events.emit({ type: 'member.changed', memberId });
		});
	}

	/** 对账数据库里留存的基线，包括运行时关闭期间的文件修改。 */
	checkExternalChanges(): void {
		this.db.transaction(() => {
			for (const member of this.members.list()) {
				if (member.type !== 'ai' || member.deleted) continue;
				const known = this.readCurrentFile(member.memberId);
				if (known === undefined) continue;
				this.members.saveMemory(member.memberId, known);
				const saved = this.stored(member.memberId);
				if (!saved) continue;
				const current = memoryState(saved, known);
				if (current === saved) continue;
				this.persist(member.memberId, current);
				this.events.emit({ type: 'member.changed', memberId: member.memberId });
			}
		});
	}
}

function memoryState(saved: IMemorySnapshot | undefined, known: string, source: MemorySource = 'user'): IMemorySnapshot {
	if (!saved) return { opening: known, known, pending: null, notified: null };
	if (known === saved.opening) {
		return saved.known === known && saved.pending === null && saved.notified === null
			? saved : { opening: known, known, pending: null, notified: null };
	}
	return known === saved.known ? saved : { ...saved, known, pending: source, notified: source === 'member' ? saved.notified : null };
}

/** 对记忆执行一个修改，返回新内容。原文找不到或不止一处时报错，并在报错里附上当前全文。 */
export function applyMemoryOperation(current: string, operation: MemoryOperation): string {
	// 工具结果第一句先说结论，再接原因；有记忆时接一行「这是最新记忆全文：」再换行写全文，模型照着全文就能直接重做。
	const failure = (reason: string) => invalid(`${MEMORY_UPDATE_FAILED}${reason}${current ? `${LATEST_MEMORY}\n${current}` : ''}`);
	if (operation.op === 'add') {
		const text = operation.text.trim();
		if (!text) throw invalid('text must not be empty.');
		return current ? `${current}\n${text}` : text;
	}
	const { oldText, newText } = operation;
	if (!oldText.trim()) throw invalid('old_text must not be empty.');
	const index = current.indexOf(oldText);
	if (index < 0) throw failure(current ? 'old_text was not found in the memory; check it against the latest full memory, correct it and try again.' : 'The memory is currently empty; there is nothing to replace.');
	if (current.indexOf(oldText, index + 1) >= 0) throw failure('old_text appears more than once in the memory; check it against the latest full memory, include more of the original text and try again.');
	let end = index + oldText.length;
	// 删掉整行时连同换行一起删，不留空行。
	if (!newText && (index === 0 || current[index - 1] === '\n') && current[end] === '\n') end++;
	return normalize(current.slice(0, index) + newText + current.slice(end));
}

/** 用工具修改时的上限检查：改完超过上限并且比原来长才拒绝，超限后缩短的修改仍然可以做。 */
export function checkMemoryLimit(current: string, next: string): void {
	if (next.length > MEMORY_LIMIT && next.length > current.length) {
		// 当前就已经超了（压缩后出现的）和改完才超，是两种情况，说法不同。
		const reason = current.length > MEMORY_LIMIT ? `The memory is currently ${current.length} characters, over the ${MEMORY_LIMIT}-character limit; tidy it up yourself and try again.` : `The memory would reach ${next.length} characters, over the ${MEMORY_LIMIT}-character limit (currently ${current.length}); tidy it up yourself and try again.`;
		throw invalid(`${MEMORY_UPDATE_FAILED}${reason}${current ? `${LATEST_MEMORY}\n${current}` : ''}`);
	}
}

/** 写给成员看的字数说明。 */
export function memoryLength(text: string): string {
	return text.length > MEMORY_LIMIT
		? `Memory contains ${text.length} characters, over the ${MEMORY_LIMIT}-character limit.`
		: `Memory contains ${text.length} of ${MEMORY_LIMIT} characters.`;
}

function normalize(text: string): string {
	return text.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
