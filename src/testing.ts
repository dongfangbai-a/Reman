import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { runtimeDirectories } from './dataDirectory.ts';
import type { IMemberDefinition } from './members/definition.ts';
import type { IMember } from './members/members.ts';
import { cacheKeyFor } from './models/cacheKey.ts';
import type { IModelRequest } from './models/client.ts';
import { ModelConfig } from './models/config.ts';
import { compactionPrompt } from './runs/compactionPrompt.ts';
import { Runtime, type IRuntimeOptions } from './runtime.ts';

/** 测试结束时删掉的临时目录。 */
export function temporaryDirectory(t: TestContext): string {
	const directory = mkdtempSync(join(tmpdir(), 'reman-runtime-test-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/**
 * 把进程的 HOME 指到临时目录：测试里起的交互式 bash 终端（历史文件、~/.bash_profile）不碰用户真实的主目录，
 * 也不会因为没设 HOME 把 .bash_history 写进当前目录（仓库根）。测试结束时恢复。
 */
export function isolateHome(t: TestContext): void {
	const previous = process.env['HOME'];
	process.env['HOME'] = temporaryDirectory(t);
	t.after(() => {
		if (previous === undefined) delete process.env['HOME'];
		else process.env['HOME'] = previous;
	});
}

/** 路径的真实写法：Windows 的临时目录可能是 8.3 短名（RUNNER~1、SRT-SA~1），比较前两边都过一遍。 */
export function realPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/** 写进上下文的时间默认停在这一刻：测试跨过午夜时，不会多出一行追加的时间。 */
const TEST_NOW = Date.UTC(2026, 10, 5, 20, 0);

/** 测试用的运行时：内存数据库，各个目录放在临时目录里。 */
export function testRuntime(t: TestContext, options: Partial<IRuntimeOptions> = {}): Runtime {
	const directory = temporaryDirectory(t);
	return new Runtime(':memory:', {
		dataDirectory: directory, ...runtimeDirectories(directory), portableGitDirectory: null, timelineNow: () => TEST_NOW, ...options,
	});
}

/** 把成员时间线里还在上下文里的内容都标成已删除：查历史不查还在上下文里的内容，这样就都查得到。 */
export function leaveContext(runtime: Runtime, memberId: string): void {
	runtime.db.run(`UPDATE timeline_items SET context_state = 'pruned' WHERE member_id = ? AND context_state = 'visible'`, memberId);
}

/** 建一个 AI 成员（写成员文件夹）。 */
export function addAi(runtime: Runtime, name: string, definition: IMemberDefinition = {}): IMember {
	const member = runtime.memberFolders.create(name, { definition });
	rememberMember(runtime, member.memberId);
	return member;
}

/**
 * prompt_cache_key 和成员的对应。请求本身只带 key，不带成员 ID（那是算 key 的输入，不该进请求），
 * 假模型要按成员决定回什么，就在这里反查。测试和脚本里用，运行时用不到。
 */
const cacheKeyOwners = new Map<string, string>();

/** 记下一个成员的 key 归谁。addAi 会调；自己建成员的地方（脚本）要显式调一次。 */
export function rememberMember(runtime: Runtime, memberId: string): void {
	cacheKeyOwners.set(cacheKeyFor(runtime.cacheSalt, memberId), memberId);
}

/** 这条请求是哪个成员发的。没登记过就报错，免得静默当成别人。 */
export function memberOfRequest(request: IModelRequest): string {
	const memberId = cacheKeyOwners.get(request.promptCacheKey);
	if (memberId === undefined) throw new Error(`没登记过这个 prompt_cache_key 属于哪个成员：${request.promptCacheKey}`);
	return memberId;
}

/** 假模型按 developer 任务说明区分整理和对话。纠错时任务说明仍在，末尾另有校验反馈。 */
export function compactionTaskOf(request: Pick<IModelRequest, 'input'>): string | undefined {
	for (const item of request.input) {
		if (!('role' in item) || item.role !== 'developer' || !('content' in item) || !Array.isArray(item.content)) continue;
		const text = item.content[0]?.text;
		if (typeof text === 'string' && text.startsWith(compactionPrompt.taskHead)) return text;
	}
	return undefined;
}

export function isCompaction(request: IModelRequest): boolean {
	return compactionTaskOf(request) !== undefined;
}

/** 测试用的模型配置：一个供应商 test，默认用第一个模型。 */
export function testModels(models: readonly object[] = [{ model: 'fake' }]): ModelConfig {
	const first = (models[0] as { model: string } | undefined)?.model ?? 'fake';
	return new ModelConfig(() => ({
		defaultModel: { provider: 'test', model: first },
		providers: [{ id: 'test', baseUrl: 'http://127.0.0.1:1', apiKey: 'test', models }],
	}));
}

/** 明确授权测试模型用于下属创建；普通测试仍用缺省关闭的配置。 */
export function testSubMemberModels(): ModelConfig {
	const ref = { provider: 'test', model: 'fake' };
	return new ModelConfig(() => ({
		defaultModel: ref, defaultSubMemberModel: ref,
		providers: [{ id: ref.provider, baseUrl: 'http://127.0.0.1:1', apiKey: 'test', models: [{ model: ref.model, allowMemberAllocation: true }] }],
	}));
}

/** 请求里的时间线部分（压缩请求还有最后的任务说明）：去掉开头的身份和规则、成员设定到通讯录那条用户消息。 */
export function timelineOf(input: readonly object[]): object[] {
	return input.filter(raw => {
		const item = raw as Record<string, any>;
		if (item['role'] === 'developer') return false;
		const text = item['role'] === 'user' && Array.isArray(item['content']) ? item['content'][0]?.text : undefined;
		return !(typeof text === 'string' && /^# (Member profile|Your memory|Runtime environment)\n/.test(text));
	});
}

/** 请求开头那条用户消息的正文：成员设定、记忆、运行环境和通讯录。 */
export function openingOf(input: readonly object[]): string {
	return String((input[1] as Record<string, any>)['content'][0].text);
}

/** 请求开头「# Your memory」一节的正文，没有这一节时是 undefined。 */
export function memoryOf(input: readonly object[]): string | undefined {
	return /^# Your memory\n(?:Your memory contains \d+ characters, exceeding the limit of \d+\.\nUse manage_memory to merge or trim it yourself\.\n\n)?This is what you wrote down yourself\.\n\n([\s\S]*?)\n\n# Runtime environment\n/m.exec(openingOf(input))?.[1];
}

/** 去掉上下文里只有内容编号的消息（连同写在编号后面的时间），方便对比。时间单独在「时间」的测试里看。 */
export function withoutNumbers(input: readonly object[]): object[] {
	const isNumber = (raw: unknown) => {
		const item = raw as Record<string, any>;
		return item['role'] === 'user' && Array.isArray(item['content']) && item['content'].length === 1
			&& item['content'][0]?.type === 'input_text' && /^\[content \d+\]( Time: [^\n]*)?$/.test(String(item['content'][0]['text']));
	};
	return input.filter(raw => !isNumber(raw));
}
