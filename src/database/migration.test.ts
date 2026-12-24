import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { EventHub } from '../common/events.ts';
import { Attachments } from '../messages/attachments.ts';
import { Resources } from '../resources/resources.ts';
import { Timeline } from '../timeline/timeline.ts';
import { Database } from './database.ts';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts';

/** 从当前 schema 里去掉 v39 新增的索引，得到 v38 的结构。 */
function schemaBefore39(): string {
	const schema = SCHEMA_SQL.replace('\nCREATE INDEX model_requests_started_idx ON model_requests (started_at);', '');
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

test('表结构升级 38→39：只补 model_requests.started_at 索引，数据保留且与新建库一致', t => {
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
	raw.exec('PRAGMA user_version = 40');
	raw.close();
	assert.throws(() => Database.open(path, new EventHub()), /更新版本的 Reman/);
	const backup = new DatabaseSync(backupPath);
	assert.equal(backup.prepare('PRAGMA user_version').get()!['user_version'], 37);
	backup.close();
	rmSync(directory, { recursive: true, force: true });
});

test('不支持的版本不会新建备份', t => {
	for (const version of [36, 40]) {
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
