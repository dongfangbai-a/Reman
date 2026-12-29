import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { EventHub } from '../common/events.ts';
import { runtimeDirectories } from '../dataDirectory.ts';
import type { IModelRequest } from '../models/client.ts';
import { Runtime } from '../runtime.ts';
import { testModels } from '../testing.ts';
import { Attachments } from '../messages/attachments.ts';
import { Resources } from '../resources/resources.ts';
import { Timeline } from '../timeline/timeline.ts';
import { Database } from './database.ts';
import { SCHEMA_SQL, SCHEMA_V40_ADDITIONS, SCHEMA_V41_ADDITIONS, SCHEMA_V42_ADDITIONS, SCHEMA_V43_ADDITIONS, SCHEMA_V44_ADDITIONS, SCHEMA_V45_ADDITIONS, SCHEMA_V46_ADDITIONS, SCHEMA_VERSION } from './schema.ts';

function schemaBefore40(): string {
	return SCHEMA_SQL.replace(SCHEMA_V46_ADDITIONS, '').replace(SCHEMA_V45_ADDITIONS, '').replace(SCHEMA_V44_ADDITIONS, '').replace(SCHEMA_V43_ADDITIONS, '').replace(SCHEMA_V42_ADDITIONS, '').replace(SCHEMA_V41_ADDITIONS, '').replace(SCHEMA_V40_ADDITIONS, '');
}

/** 从 v39 去掉 started_at 索引，得到 v38 的结构。 */
function schemaBefore39(): string {
	const schema = schemaBefore40().replace('\nCREATE INDEX model_requests_started_idx ON model_requests (started_at);', '');
	assert.doesNotMatch(schema, /model_requests_started_idx/);
	return schema;
}

/** 造一个 v37 的完整旧库；时间线条目由各测试自己插。 */
function oldDatabase(path: string): DatabaseSync {
	const old = new DatabaseSync(path);
	const oldSchema = schemaBefore39()
		.replace('\n\t-- 成员内的内容编号：从 1 开始，按 item_id 顺序递增；给模型看的编号和压缩方案都用它。\n\tcontent_number INTEGER NOT NULL,', '')
		.replace('\nCREATE UNIQUE INDEX timeline_items_content_number_idx ON timeline_items (member_id, content_number);', '');
	assert.doesNotMatch(oldSchema, /content_number/);
	assert.doesNotMatch(oldSchema, /model_requests_started_idx/);
	old.exec(oldSchema);
	old.exec("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	old.exec("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_B', 'B', 'ai', 0)");
	old.exec('PRAGMA user_version = 37');
	return old;
}

function insertItem(database: DatabaseSync, itemId: number, memberId: string, kind: string, payload: unknown): void {
	database.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(itemId, memberId, kind, payload === undefined ? null : JSON.stringify(payload));
}

/** 造一个 v38 的库：比 v37 多 content_number，还没有 v39 的 started_at 索引。 */
function databaseV38(path: string): DatabaseSync {
	const old = new DatabaseSync(path);
	old.exec(schemaBefore39());
	old.exec('PRAGMA user_version = 38');
	return old;
}

function schemaEntries(database: Database | DatabaseSync) {
	const rows = database instanceof DatabaseSync
		? database.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'timeline_items' ORDER BY type, name").all()
		: database.all<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'timeline_items' ORDER BY type, name");
	return rows.map(raw => {
		const row = raw as { type: string; name: string; sql: string | null };
		return { type: row.type, name: row.name, sql: (row.sql ?? '').replace('CREATE TABLE "timeline_items"', 'CREATE TABLE timeline_items') };
	});
}

test('表结构升级：按成员回填内容编号，并把旧摘要/说明锚点换成成员内编号', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const old = oldDatabase(path);
	insertItem(old, 10, 'M_A', 'user_input', { text: 'A 第一条' });
	insertItem(old, 20, 'M_A', 'summary', { text: 'A 的摘要', anchorItemId: 10 });
	insertItem(old, 30, 'M_A', 'omission', { anchorItemId: 10, count: 1 });
	insertItem(old, 40, 'M_B', 'user_input', { text: 'B 第一条' });
	insertItem(old, 50, 'M_B', 'summary', { text: 'B 的摘要', anchorItemId: 40 });
	insertItem(old, 60, 'M_B', 'user_input', { text: 'B 第二条' });
	// 时间线表自己的 summary_item_id 也指向条目；重建后自引用外键仍要成立。
	old.exec('UPDATE timeline_items SET summary_item_id = 10 WHERE item_id = 20');
	// 别的表也指向时间线条目；重建表后外键检查要仍然通过。
	old.exec("INSERT INTO messages (message_id, conversation_key, sender_member_id, direct_member_id, text, sent_at, sender_item_id) VALUES (1, 'direct:M_A:M_B', 'M_A', 'M_B', 'x', 0, 10)");
	old.close();

	const db = Database.open(path, new EventHub());
	t.after(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});

	const rows = db.all<{ item_id: number; content_number: number; payload_json: string | null }>(
		'SELECT item_id, content_number, payload_json FROM timeline_items ORDER BY item_id',
	);
	assert.deepEqual(rows.map(row => [row.item_id, row.content_number]), [
		[10, 1], [20, 2], [30, 3], [40, 1], [50, 2], [60, 3],
	]);
	const summaryA = JSON.parse(rows[1]!.payload_json!) as Record<string, unknown>;
	const omissionA = JSON.parse(rows[2]!.payload_json!) as Record<string, unknown>;
	const summaryB = JSON.parse(rows[4]!.payload_json!) as Record<string, unknown>;
	assert.equal(summaryA['anchorContentNumber'], 1);
	assert.equal(omissionA['anchorContentNumber'], 1);
	assert.equal(summaryB['anchorContentNumber'], 1);
	assert.equal('anchorItemId' in summaryA, false);
	assert.equal('anchorItemId' in omissionA, false);
	assert.ok(db.get("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'timeline_items_content_number_idx'"));
	assert.ok(db.get("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'model_requests_started_idx'"));
	assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')!.user_version, SCHEMA_VERSION);
	assert.ok(existsSync(`${path}.bak`));

	// .bak 必须是迁移前那份完整的 v37 库，不是空文件或迁移后的快照。
	const backup = new DatabaseSync(`${path}.bak`);
	assert.equal(backup.prepare('PRAGMA user_version').get()!['user_version'], 37);
	assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM timeline_items').get()!['count'], 6);
	assert.equal(backup.prepare('PRAGMA table_info(timeline_items)').all().some(row => row['name'] === 'content_number'), false);
	assert.equal(backup.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'model_requests_started_idx'").get(), undefined);
	assert.equal(JSON.parse(backup.prepare('SELECT payload_json FROM timeline_items WHERE item_id = 20').get()!['payload_json'] as string)['anchorItemId'], 10);
	backup.close();

	// 迁移库与新建库的时间线表、全部索引都要一致，不只比 table_info 和唯一索引名。
	const fresh = new DatabaseSync(':memory:');
	fresh.exec(SCHEMA_SQL);
	assert.deepEqual(schemaEntries(db), schemaEntries(fresh));
	fresh.close();

	// 迁移后的库还能继续写入，两个成员各自从自己的最大值后面接着分配。
	const timeline = new Timeline(db, new EventHub(), new Attachments(db, new Resources(join(directory, 'resources'))));
	assert.equal(timeline.appendUserInput('M_A', { text: '迁移后写入' }).contentNumber, 4);
	assert.equal(timeline.appendUserInput('M_B', { text: '迁移后写入' }).contentNumber, 4);
});

test('表结构升级 38→40：补请求索引和 v40 表，数据保留且与新建库一致', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const old = databaseV38(path);
	old.exec("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	old.exec("INSERT INTO runs (member_id, kind, status, started_at, ended_at) VALUES ('M_A', 'response', 'completed', 1, 2)");
	old.exec("INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, input_tokens, cached_tokens, output_tokens, started_at, ended_at) VALUES (1, 'response', 'test', 'fake', 0, 'completed', 120, 80, 7, 1, 2)");
	old.close();

	const db = Database.open(path, new EventHub());
	t.after(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});

	assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')!.user_version, SCHEMA_VERSION);
	assert.ok(db.get("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'model_requests_started_idx'"));
	assert.deepEqual({ ...db.get<Record<string, unknown>>('SELECT provider, model, input_tokens, cached_tokens, output_tokens FROM model_requests WHERE request_id = 1') }, {
		provider: 'test', model: 'fake', input_tokens: 120, cached_tokens: 80, output_tokens: 7,
	});
	assert.ok(existsSync(`${path}.bak`));
	const backup = new DatabaseSync(`${path}.bak`);
	assert.equal(backup.prepare('PRAGMA user_version').get()!['user_version'], 38);
	assert.deepEqual({ ...db.get<Record<string, unknown>>('SELECT reasoning_tokens, predicted_input_tokens, replay_proof FROM model_requests WHERE request_id = 1') },
		{ reasoning_tokens: null, predicted_input_tokens: null, replay_proof: null });
	assert.equal(backup.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'model_requests_started_idx'").get(), undefined);
	backup.close();

	const fresh = new DatabaseSync(':memory:');
	fresh.exec(SCHEMA_SQL);
	const schema = (source: Database | DatabaseSync) => (source instanceof DatabaseSync
		? source.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
		: source.all<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"))
		.map(row => ({ ...(row as { type: string; name: string; sql: string | null }), sql: (row as { sql: string | null }).sql ?? '' }));
	assert.deepEqual(schema(db), schema(fresh));
	fresh.close();
});

test('空时间线也能迁移', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	oldDatabase(path).close();
	const db = Database.open(path, new EventHub());
	t.after(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM timeline_items')!.count, 0);
	assert.ok(existsSync(`${path}.bak`));
});

test('迁移遇到坏 JSON 或找不到锚点时保留原值，坏 user_input/其它条目也能读', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const old = oldDatabase(path);
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(10, 'M_A', 'summary', '{"text":"坏掉的 JSON"');
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(20, 'M_A', 'user_input', '{"text":"也坏掉的"');
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(30, 'M_A', 'reminder', '{"note":"也坏掉的"');
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(40, 'M_A', 'plan', '{"items":[');
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(50, 'M_A', 'pruning', '{"counts":');
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(60, 'M_A', 'memory_change', '{"operations":');
	old.prepare('INSERT INTO timeline_items (item_id, member_id, kind, payload_json, wakes, context_state, created_at) VALUES (?, ?, ?, ?, 0, \'visible\', 0)')
		.run(70, 'M_A', 'optimization', '{"trigger":');
	// 合法 JSON 但形状不对：拼上下文要读字段的种类也应该走占位。
	insertItem(old, 80, 'M_A', 'plan', { x: 1 });
	insertItem(old, 90, 'M_A', 'reminder', {});
	insertItem(old, 100, 'M_A', 'optimization', { x: 1 });
	insertItem(old, 110, 'M_A', 'external_event', { source: 'x', text: 'y', meta: null });
	old.close();

	const db = Database.open(path, new EventHub());
	t.after(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	assert.ok(existsSync(`${path}.bak`));
	const timeline = new Timeline(db, new EventHub(), new Attachments(db, new Resources(join(directory, 'resources'))));
	const items = timeline.all('M_A');
	assert.equal(items.length, 11);
	const summary = items.find(item => item.kind === 'summary');
	assert.equal(summary?.kind, 'summary');
	if (summary?.kind !== 'summary') throw new Error('应保留摘要条目');
	assert.equal(summary.summary.anchorContentNumber, 1);
	assert.ok(summary.summary.text.length > 0);
	const input = items.find(item => item.kind === 'user_input');
	assert.equal(input?.kind, 'user_input');
	if (input?.kind !== 'user_input') throw new Error('应保留用户输入条目');
	assert.ok(input.input.text.length > 0);
	assert.equal(input.input.attachments.length, 0);
	// 只给用户看的记录保持原 kind，不会被降级成会进上下文的 change_notice。
	for (const kind of ['pruning', 'memory_change', 'optimization'] as const) {
		assert.ok(items.some(item => item.kind === kind), `应保留 ${kind}`);
	}
	// 合法 JSON 但形状不对的 plan/reminder 走占位。
	assert.equal(items.filter(item => item.kind === 'change_notice').length, 5);
});

test('附件缺失时保持数组长度，不让下标错位', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const old = oldDatabase(path);
	old.exec("INSERT INTO attachments (attachment_id, resource_id, name, kind, mime_type, size, created_at) VALUES ('A_REAL', 'R_REAL', 'real.txt', 'file', 'text/plain', 3, 0)");
	insertItem(old, 10, 'M_A', 'user_input', { text: '三个附件', attachments: ['A_MISSING', 42, 'A_REAL'] });
	old.close();
	const db = Database.open(path, new EventHub());
	t.after(() => {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const timeline = new Timeline(db, new EventHub(), new Attachments(db, new Resources(join(directory, 'resources'))));
	const input = timeline.all('M_A')[0];
	assert.equal(input?.kind, 'user_input');
	if (input?.kind !== 'user_input') throw new Error('应保留用户输入条目');
	assert.equal(input.input.attachments.length, 3);
	assert.equal(input.input.attachments[0]!.attachmentId, 'A_MISSING');
	assert.equal(input.input.attachments[0]!.path, '');
	assert.equal(input.input.attachments[1]!.attachmentId, '');
	assert.equal(input.input.attachments[1]!.path, '');
	assert.equal(input.input.attachments[2]!.attachmentId, 'A_REAL');
	assert.equal(input.input.attachments[2]!.name, 'real.txt');
});

test('迁移后的外键检查失败时给出表名和 rowid', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const old = oldDatabase(path);
	old.exec('PRAGMA foreign_keys = OFF');
	old.exec("INSERT INTO plans (member_id, items_json, shown_item_id, updated_at) VALUES ('M_A', '[]', 9999, 0)");
	old.close();
	assert.throws(() => Database.open(path, new EventHub()), /plans.*rowid/);
	const raw = new DatabaseSync(path);
	assert.equal(raw.prepare('PRAGMA user_version').get()!['user_version'], 37);
	raw.close();
	assert.ok(existsSync(`${path}.bak`));
	rmSync(directory, { recursive: true, force: true });
});

test('不支持的版本先报错，不覆盖已有备份', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const old = oldDatabase(path);
	insertItem(old, 10, 'M_A', 'user_input', { text: '第一条' });
	old.close();

	const db = Database.open(path, new EventHub());
	db.close();
	const backupPath = `${path}.bak`;
	const backupBefore = new DatabaseSync(backupPath);
	assert.equal(backupBefore.prepare('PRAGMA user_version').get()!['user_version'], 37);
	backupBefore.close();

	const raw = new DatabaseSync(path);
	raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
	raw.close();
	assert.throws(() => Database.open(path, new EventHub()), /更新版本的 Reman/);
	const backup = new DatabaseSync(backupPath);
	assert.equal(backup.prepare('PRAGMA user_version').get()!['user_version'], 37);
	backup.close();
	rmSync(directory, { recursive: true, force: true });
});

test('不支持的版本不会新建备份', t => {
	for (const version of [36, SCHEMA_VERSION + 1]) {
		const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
		const path = join(directory, 'reman.db');
		const old = oldDatabase(path);
		old.exec(`PRAGMA user_version = ${version}`);
		old.close();
		assert.throws(() => Database.open(path, new EventHub()));
		assert.equal(existsSync(`${path}.bak`), false);
		rmSync(directory, { recursive: true, force: true });
	}
});

test('版本已经相同不产生备份', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	const path = join(directory, 'reman.db');
	const db = new DatabaseSync(path);
	db.exec(SCHEMA_SQL);
	db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
	db.close();
	const opened = Database.open(path, new EventHub());
	opened.close();
	assert.equal(existsSync(`${path}.bak`), false);
	rmSync(directory, { recursive: true, force: true });
});

function startingDatabase(path: string, version: number): DatabaseSync {
	if (version === 37) return oldDatabase(path);
	const db = new DatabaseSync(path);
	db.exec(version === 38 ? schemaBefore39() : version === 39 ? schemaBefore40() : SCHEMA_SQL.replace(SCHEMA_V46_ADDITIONS, '').replace(version <= 44 ? SCHEMA_V45_ADDITIONS : '', '').replace(version <= 43 ? SCHEMA_V44_ADDITIONS : '', '').replace(version <= 42 ? SCHEMA_V43_ADDITIONS : '', '').replace(version <= 41 ? SCHEMA_V42_ADDITIONS : '', '').replace(version <= 40 ? SCHEMA_V41_ADDITIONS : '', ''));
	db.exec(`PRAGMA user_version = ${version}`);
	db.exec("INSERT INTO members (member_id, name, type, created_at) VALUES ('M_A', 'A', 'ai', 0)");
	return db;
}

test('v39 成员目录缺失，首次升级软删除并保留无快照的记忆备份', async t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-memory-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'runtime.sqlite');
	const old = startingDatabase(path, 39);
	try {
		old.prepare('INSERT INTO member_states (member_id) VALUES (?)').run('M_A');
		old.prepare('UPDATE members SET memory = ? WHERE member_id = ?').run('迁移前的记忆', 'M_A');
	} finally {
		old.close();
	}
	const options = { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null };
	const requests: IModelRequest[] = [];
	const runtime = new Runtime(path, { ...options, models: testModels(),
		modelClient: { async respond(request) { requests.push(request); return { output: [], usage: undefined }; } },
	});
	try {
		assert.equal(runtime.members.get('M_A')?.deleted, true);
		assert.equal(runtime.memories.stored('M_A'), undefined);
		assert.equal(runtime.members.backup('M_A').memory, '迁移前的记忆');
		runtime.restoreMember('M_A');
		runtime.runs.start();
		runtime.timeline.appendUserInput('M_A', { text: '继续' });
		await runtime.runs.idle();
		assert.match(JSON.stringify(requests[0]!.input[1]), /迁移前的记忆/);
		assert.equal(runtime.memories.stored('M_A')?.opening, '迁移前的记忆');
	} finally {
		await runtime.close();
	}
});

test('v39 的单独与混合历史说明按原文回放，不恢复自主协作授权', async t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-history-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'runtime.sqlite');
	const options = { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null };
	const folder = join(options.membersDirectory, 'A');
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, 'member.json'), JSON.stringify({ autonomy: true, timeAwareness: false }));
	const authorization = 'The user has authorized you to create AI members or group chats on your own to help with the work: decide for yourself, based on the task, whether they are really needed, how many, how to organize them, and when to communicate with them. Working with several members is meant to get the work done with higher quality and higher efficiency; do not do worthless things like creating AI members and never using them. The AI members and group chats you create are yours to direct; you remain the one ultimately responsible to the user. To create AI members, use the manage-members skill; to create and manage group chats, use the manage_group tool. When you deliver the final result, you do not need to clean up AI members or group chats unless the user explicitly asks. You do not have the manage-members skill right now, so you cannot create AI members; ask the user to enable it if you need to. You do not have the manage_group tool right now, so you cannot create group chats; ask the user to enable it if you need to.';
	const original = [
		{ text: `Runtime update | Autonomous collaboration\n${authorization}`, brief: '开启自主协作' },
		{ text: `Runtime update\n\n## Environment\n- Working directory changed to the project directory.\n\n## Autonomous collaboration\n${authorization}`, brief: '工作目录变更；开启自主协作' },
	];
	const memberId = 'M_A';
	const old = startingDatabase(path, 39);
	try {
		old.prepare('INSERT INTO member_states (member_id) VALUES (?)').run(memberId);
		const insert = old.prepare(`INSERT INTO timeline_items (member_id, content_number, kind, payload_json, wakes, context_state, created_at)
			VALUES (?, ?, 'change_notice', ?, 0, 'visible', 0)`);
		for (const [index, notice] of original.entries()) insert.run(memberId, index + 1, JSON.stringify(notice));
	} finally {
		old.close();
	}
	const requests: IModelRequest[] = [];
	for (let restart = 0; restart < 2; restart++) {
		const runtime = new Runtime(path, { ...options, models: testModels(),
			modelClient: { async respond(request) { requests.push(request); return { output: [], usage: undefined }; } },
		});
		try {
			const read = () => runtime.db.all<{ payload_json: string }>('SELECT payload_json FROM timeline_items WHERE member_id = ? AND kind = \'change_notice\' ORDER BY item_id', memberId).map(row => row.payload_json);
			assert.deepEqual(read(), original.map(notice => JSON.stringify(notice)));
			assert.equal(runtime.tools.available(memberId).some(tool => tool.name === 'sub_members' || tool.name === 'manage_group'), false);
			const result = await runtime.tools.call({ memberId, signal: new AbortController().signal, workingDirectory: directory },
				'sub_members', '{"action":"create"}');
			assert.equal(result.isError, true);
			assert.equal(runtime.members.list().length, 1);
			runtime.runs.start();
			runtime.timeline.appendUserInput(memberId, { text: '继续' });
			await runtime.runs.idle();
			const request = requests[restart]!;
			const text = (input: object) => (input as { content?: readonly { text?: string }[] }).content?.[0]?.text;
			assert.deepEqual(request.input.map(text).filter(value => value?.includes(authorization)), original.map(notice => notice.text));
			assert.doesNotMatch(JSON.stringify(request.input.slice(0, 2)), /Autonomous collaboration|The user has authorized you to create AI members/);
			assert.deepEqual(read(), original.map(notice => JSON.stringify(notice)));
			if (restart === 1) {
				assert.deepEqual(request.tools, requests[0]!.tools);
				assert.deepEqual(request.input.slice(0, requests[0]!.input.length), requests[0]!.input);
			}
		} finally {
			await runtime.close();
		}
	}
});

test('v41 的明确失败、边界缺失和未领取输入分别恢复', async t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-wake-'));
	const path = join(directory, 'runtime.sqlite');
	const options = { ...runtimeDirectories(directory), dataDirectory: directory, portableGitDirectory: null };
	const old = startingDatabase(path, 41);
	const insertInput = old.prepare(`INSERT INTO timeline_items (item_id, content_number, member_id, kind, payload_json, wakes, context_state, created_at)
		VALUES (?, ?, ?, 'user_input', ?, 1, 'visible', 0)`);
	try {
		for (const [index, name] of ['A', 'B', 'C', 'D', 'E', 'F', 'G'].entries()) {
			const id = `M_${name}`;
			if (name !== 'A') old.prepare("INSERT INTO members (member_id, name, type, created_at) VALUES (?, ?, 'ai', 0)").run(id, name);
			old.prepare('INSERT INTO member_states (member_id) VALUES (?)').run(id);
			const folder = join(options.membersDirectory, name);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, 'member.json'), '{}');
			const original = index * 10 + 1;
			insertInput.run(original, 1, id, JSON.stringify({ text: `旧输入${name}` }));
			if (name === 'D') continue;
			const running = name === 'E';
			const stopped = name === 'F' || name === 'G';
			const status = running ? 'running' : stopped ? 'stopped' : 'failed';
			const run = old.prepare(`INSERT INTO runs (member_id, kind, status, error, started_at, ended_at)
				VALUES (?, 'response', ?, ?, 0, ?)`).run(id, status, running ? null : stopped ? '旧版退出' : '旧失败', running ? null : 4).lastInsertRowid;
			if (name === 'B' || name === 'G') continue;
			const request = old.prepare(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status,
				started_at, ended_at, attempt_count, attempt_started_at, input_tokens) VALUES (?, 'response', 'test', 'fake', ?, ?, 0, ?, 1, 1, 11)`)
				.run(run, original, status, running ? null : 4).lastInsertRowid;
			if (name === 'C') insertInput.run(original + 1, 2, id, JSON.stringify({ text: '失败后新的输入' }));
			if (running) old.prepare(`INSERT INTO model_request_attempts (request_id, attempt, started_at, ended_at, status, decision_json)
				VALUES (?, 1, 1, 2, 'failed', ?)`).run(request, JSON.stringify({ reason: 'retry', nextAt: Date.now() - 1, maxRetries: 4 }));
		}
	} finally { old.close(); }
	const calls: IModelRequest[] = [];
	const runtime = new Runtime(path, { ...options, models: testModels(), modelClient: { async respond(request) {
		calls.push(request);
		return { output: [], usage: { inputTokens: 12, outputTokens: 2 } };
	} } });
	t.after(async () => { await runtime.close(); rmSync(directory, { recursive: true, force: true }); });
	runtime.runs.start();
	await runtime.runs.idle();
	assert.equal(calls.length, 2);
	const sent = calls.map(call => JSON.stringify(call.input));
	assert.ok(sent.some(input => input.includes('旧输入C') && input.includes('失败后新的输入')));
	assert.ok(sent.some(input => input.includes('旧输入D')));
	assert.equal(runtime.runs.stopReason('M_A')?.status, 'failed');
	assert.equal(runtime.runs.stopReason('M_B')?.issue?.code, 'position_unknown');
	assert.equal(runtime.runs.stopReason('M_E')?.status, 'interrupted');
	assert.equal(runtime.runs.usage().inputTokens, 24);
	assert.equal(runtime.db.get<{ user_version: number }>('PRAGMA user_version')?.user_version, SCHEMA_VERSION);
	assert.deepEqual(runtime.db.all('PRAGMA foreign_key_check'), []);
	const backup = new DatabaseSync(`${path}.bak`, { readOnly: true });
	try {
		assert.equal(backup.prepare('PRAGMA user_version').get()?.['user_version'], 41);
		assert.equal(backup.prepare('SELECT COUNT(*) AS total FROM runs').get()?.['total'], 6);
	} finally { backup.close(); }
	for (const id of ['M_F', 'M_G']) {
		const stop = runtime.runs.stopReason(id)!;
		assert.equal(stop.status, 'interrupted');
		assert.equal(runtime.runs.retryEligibility(id).canSchedule, true);
		if (id === 'M_G') assert.equal(stop.issue?.code, 'position_unknown');
		runtime.runs.retry(id, stop.runId);
		await runtime.runs.idle();
		assert.ok(JSON.stringify(calls.at(-1)?.input).includes(`旧输入${id.slice(-1)}`));
	}
	assert.equal(calls.length, 4);
});

function schemaOf(db: DatabaseSync) {
	return db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
}

for (const version of [37, 38, 39, 40, 41, 42, 43, 44, 45]) {
	for (const step of [...version === 37 ? ['37→38'] : [], ...version <= 38 ? ['38→39'] : [], ...version <= 39 ? ['39→40'] : [], ...version <= 40 ? ['40→41'] : [], ...version <= 41 ? ['41→42'] : [], ...version <= 42 ? ['42→43'] : [], ...version <= 43 ? ['43→44'] : [], ...version <= 44 ? ['44→45'] : [], '45→46', '最终校验']) {
		test(`从 ${version} 升级时 ${step} 失败，回滚整个迁移并允许重试`, t => {
			const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
			t.after(() => rmSync(directory, { recursive: true, force: true }));
			const path = join(directory, 'runtime.sqlite');
			const old = startingDatabase(path, version);
			old.exec('PRAGMA journal_mode = WAL');
			old.exec('PRAGMA wal_autocheckpoint = 0');
			old.exec("UPDATE members SET description = 'written to WAL' WHERE member_id = 'M_A'");
			const schema = schemaOf(old);
			const original = DatabaseSync.prototype.exec;
			const sql = {
				'37→38': 'PRAGMA user_version = 38', '38→39': 'PRAGMA user_version = 39', '39→40': 'PRAGMA user_version = 40',
				'40→41': 'PRAGMA user_version = 41', '41→42': 'PRAGMA user_version = 42', '42→43': 'PRAGMA user_version = 43', '43→44': 'PRAGMA user_version = 44', '44→45': 'PRAGMA user_version = 45', '45→46': 'PRAGMA user_version = 46', '最终校验': 'PRAGMA user_version = 46',
			}[step];
			const restore = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, command: string) {
				if (command !== sql) return original.call(this, command);
				if (step === '最终校验') return original.call(this, 'PRAGMA user_version = 39');
				throw new Error('injected migration failure');
			});
			assert.throws(() => Database.open(path, new EventHub()), new RegExp(step));
			restore.mock.restore();
			assert.equal(old.prepare('PRAGMA user_version').get()?.['user_version'], version);
			assert.deepEqual(schemaOf(old), schema);
			const backup = new DatabaseSync(`${path}.bak`);
			assert.equal(backup.prepare('PRAGMA user_version').get()?.['user_version'], version);
			assert.equal(backup.prepare('SELECT description FROM members WHERE member_id = ?').get('M_A')?.['description'], 'written to WAL');
			backup.close();
			old.close();
			assert.deepEqual(readdirSync(directory).filter(name => name.includes('.bak')), ['runtime.sqlite.bak']);
			const upgraded = Database.open(path, new EventHub());
			assert.equal(upgraded.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys, 1);
			assert.equal(upgraded.get<{ user_version: number }>('PRAGMA user_version')?.user_version, SCHEMA_VERSION);
			assert.equal(upgraded.get<{ created_by_member_id: string | null }>('SELECT created_by_member_id FROM members WHERE member_id = ?', 'M_A')?.created_by_member_id, null);
			const fresh = Database.open(':memory:', new EventHub());
			const index = (database: Database) => database.get<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'timeline_items_optimization_idx'")?.sql;
			assert.equal(index(fresh), "CREATE INDEX timeline_items_optimization_idx ON timeline_items (member_id, item_id) WHERE kind = 'optimization'");
			assert.equal(index(upgraded), index(fresh));
			for (const table of ['model_requests', 'member_states']) {
				assert.deepEqual(upgraded.all(`PRAGMA table_info(${table})`), fresh.all(`PRAGMA table_info(${table})`));
			}
			fresh.close();
			upgraded.close();
		});
	}
}

test('备份失败不迁移，也不覆盖已有备份目录', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-migration-test-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'runtime.sqlite');
	startingDatabase(path, 39).close();
	mkdirSync(`${path}.bak`);
	assert.throws(() => Database.open(path, new EventHub()), /备份起始库/);
	const raw = new DatabaseSync(path);
	assert.equal(raw.prepare('PRAGMA user_version').get()?.['user_version'], 39);
	assert.equal(raw.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'context_snapshots'").get(), undefined);
	raw.close();
	assert.deepEqual(readdirSync(`${path}.bak`), []);
});

test('42→43 保留旧用量和领取位置，已有请求的写入与分时计数均未知', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-cache-usage-'));
	const path = join(directory, 'runtime.sqlite');
	const old = startingDatabase(path, 42);
	old.exec(`INSERT INTO member_states (member_id, wake_consumed_through_item_id) VALUES ('M_A', 72);
		INSERT INTO runs (member_id,kind,status,started_at,ended_at) VALUES ('M_A','response','completed',10,11);
		INSERT INTO model_requests (run_id,kind,provider,model,seen_through_item_id,status,input_tokens,cached_tokens,output_tokens,started_at,ended_at)
		VALUES (1,'response','test','fake',72,'completed',120,80,7,10,11)`);
	old.close();
	const db = Database.open(path, new EventHub());
	t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
	assert.deepEqual({ ...db.get<Record<string, unknown>>('SELECT input_tokens, cached_tokens, output_tokens, cache_write_tokens, cache_write_30m_tokens, cache_write_12h_tokens FROM model_requests') }, {
		input_tokens: 120, cached_tokens: 80, output_tokens: 7, cache_write_tokens: null, cache_write_30m_tokens: null, cache_write_12h_tokens: null,
	});
	assert.equal(db.get<{ position: number }>('SELECT wake_consumed_through_item_id AS position FROM member_states')?.position, 72);
	const backup = new DatabaseSync(`${path}.bak`, { readOnly: true });
	try { assert.equal(backup.prepare('PRAGMA user_version').get()?.['user_version'], 42); } finally { backup.close(); }
});

test('45→46 保留旧请求用量和档位，不根据请求起止时间补算输出耗时', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-output-duration-'));
	const path = join(directory, 'runtime.sqlite');
	const old = startingDatabase(path, 45);
	old.exec(`INSERT INTO runs (member_id,kind,status,started_at,ended_at) VALUES ('M_A','response','completed',10,5010);
		INSERT INTO model_requests (run_id,kind,provider,model,seen_through_item_id,status,started_at,ended_at,output_tokens,response_service_tier)
		VALUES (1,'response','test','fake',0,'completed',10,5010,100,'priority')`);
	old.close();
	const db = Database.open(path, new EventHub());
	t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
	const row = db.get<Record<string, unknown>>('SELECT output_tokens, response_service_tier, output_duration_ms FROM model_requests');
	assert.deepEqual({ ...row }, { output_tokens: 100, response_service_tier: 'priority', output_duration_ms: null });
});

test('44→45 保留旧请求与重试，发送快速档和响应档位都保持未知', t => {
	const directory = mkdtempSync(join(tmpdir(), 'reman-service-tier-'));
	const path = join(directory, 'runtime.sqlite');
	const old = startingDatabase(path, 44);
	old.exec(`INSERT INTO runs (member_id,kind,status,started_at,ended_at) VALUES ('M_A','response','completed',10,11);
		INSERT INTO model_requests (run_id,kind,provider,model,seen_through_item_id,status,started_at,ended_at,attempt_count)
		VALUES (1,'response','test','fake',0,'completed',10,11,2);
		INSERT INTO model_request_attempts (request_id,attempt,started_at,ended_at,status) VALUES (1,1,10,11,'failed')`);
	old.close();
	const db = Database.open(path, new EventHub());
	t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
	for (const table of ['model_requests', 'model_request_attempts']) {
		const row = db.get(`SELECT requested_fast_mode, response_service_tier FROM ${table}`);
		assert.ok(row);
		assert.deepEqual({ ...row }, { requested_fast_mode: null, response_service_tier: null });
	}
});
