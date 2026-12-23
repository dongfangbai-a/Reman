import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventHub } from '../common/events.ts';
import { invalid } from '../common/errors.ts';
import { MEMORY_FILE } from './definition.ts';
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

/**
 * 成员自己记下的长期记忆，存在成员文件夹的 memory.md；数据库里另存一份，成员删除后恢复时用。
 * 上下文开头放的是快照：为了不打断缓存，只在压缩之后、用户改了记忆、运行时重启时按文件重新生成；
 * 成员自己用工具改的不刷新，改了什么它在那次工具调用里看得到。
 */
export class Memories {
	private readonly directory: string;
	private readonly members: Members;
	private readonly events: EventHub;
	private readonly snapshots = new Map<string, string>();
	/** 运行时最近一次写入或读到的文件内容，用来分辨文件是不是在运行时之外被改了。 */
	private readonly known = new Map<string, string>();

	constructor(directory: string, members: Members, events: EventHub) {
		this.directory = directory;
		this.members = members;
		this.events = events;
	}

	/** 记忆的当前内容，没有时是空字符串。 */
	read(memberId: string): string {
		return this.readFile(memberId);
	}

	/** 上下文开头用的快照。 */
	snapshot(memberId: string): string {
		let snapshot = this.snapshots.get(memberId);
		if (snapshot === undefined) {
			snapshot = this.readFile(memberId);
			this.snapshots.set(memberId, snapshot);
			this.known.set(memberId, snapshot);
		}
		return snapshot;
	}

	/** 下次用到快照时按文件重新生成。 */
	refresh(memberId: string): void {
		this.snapshots.delete(memberId);
	}

	/** 写入记忆，空内容删掉文件。refresh 为 true 时同时刷新快照（压缩、用户修改）；成员用工具改的不刷新。 */
	write(memberId: string, content: string, refresh: boolean): void {
		const text = normalize(content);
		const path = this.path(memberId);
		if (text) writeFileSync(path, `${text}\n`, 'utf8');
		else rmSync(path, { force: true });
		this.known.set(memberId, text);
		this.members.saveMemory(memberId, text);
		if (refresh) this.refresh(memberId);
		this.events.emit({ type: 'member.changed', memberId });
	}

	/** 成员文件夹同步之后调用：文件在运行时之外被改了（用户直接改文件），刷新快照。数据库里存的那份跟着更新。 */
	checkExternalChanges(): void {
		const active = new Set<string>();
		for (const member of this.members.list()) {
			if (member.type !== 'ai' || member.deleted) continue;
			const memberId = member.memberId;
			active.add(memberId);
			const content = this.readFile(memberId);
			this.members.saveMemory(memberId, content);
			const known = this.known.get(memberId);
			if (content === known) continue;
			this.known.set(memberId, content);
			if (known === undefined) continue;
			this.refresh(memberId);
			this.events.emit({ type: 'member.changed', memberId });
		}
		for (const memberId of [...this.known.keys()]) {
			if (active.has(memberId)) continue;
			this.known.delete(memberId);
			this.snapshots.delete(memberId);
		}
	}

	private readFile(memberId: string): string {
		try {
			return normalize(readFileSync(this.path(memberId), 'utf8'));
		} catch {
			return '';
		}
	}

	private path(memberId: string): string {
		return join(this.directory, this.members.requireAi(memberId).name, MEMORY_FILE);
	}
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
