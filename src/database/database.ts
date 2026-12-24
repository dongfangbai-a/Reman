import { copyFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { EventHub } from '../common/events.ts';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts';

/**
 * 准备好的语句最多留这么多条。SQL 大多是写死的，几百条以内；按 IN 列表长度拼出来的会有很多种，靠这个上限挡住。
 */
const STATEMENT_CACHE_SIZE = 500;

/** 只读访问：一致性读取快照里拿到的接口，只有查询，没有写入。 */
export interface IReadOnlyDatabase {
	get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
	all<T>(sql: string, ...params: SQLInputValue[]): T[];
}

/** v37 时间线表的列，迁移重建时按这个顺序复制。 */
const TIMELINE_COLUMNS_V37 = [
	'item_id', 'member_id', 'kind', 'message_id', 'request_id', 'payload_json', 'wakes', 'context_state',
	'summary_item_id', 'seen_request_id', 'time_text', 'time_at', 'time_zone', 'time_full', 'created_at',
] as const;

/** 这一步迁移的落点；不要写成 SCHEMA_VERSION，否则以后 40 的步骤会被跳过。 */
const MIGRATION_TARGET_V38 = 38;
const MIGRATION_TARGET_V39 = 39;

/**
 * 37→38 的重建 DDL 冻结在这里，不跟当前 SCHEMA_SQL 走。
 * 以后加列时，当前 schema 变化不能悄悄影响这次迁移；39 的迁移应自己处理新列。
 */
const TIMELINE_TABLE_V38 = `
CREATE TABLE timeline_items_new (
	item_id INTEGER PRIMARY KEY,
	-- 成员内的内容编号：从 1 开始，按 item_id 顺序递增；给模型看的编号和压缩方案都用它。
	content_number INTEGER NOT NULL,
	member_id TEXT NOT NULL REFERENCES members(member_id),
	kind TEXT NOT NULL CHECK (kind IN ('message', 'group_event', 'model_output', 'tool_result', 'task_result', 'terminal_event', 'external_event', 'user_input', 'reminder', 'summary', 'omission', 'memory_change', 'pruning', 'optimization', 'change_notice', 'plan')),
	message_id INTEGER REFERENCES messages(message_id),
	request_id INTEGER REFERENCES model_requests(request_id),
	payload_json TEXT,
	wakes INTEGER NOT NULL CHECK (wakes IN (0, 1)),
	-- visible 进上下文；summarized 被摘要代替（summary_item_id 指向摘要）；pruned 被删掉；omitted 没看过的内容太多时拿出了上下文；
	-- unreturned 没有实际产出的一轮，写进来时就定下，不带回上下文。原内容都保留。
	context_state TEXT NOT NULL DEFAULT 'visible' CHECK (context_state IN ('visible', 'summarized', 'pruned', 'omitted', 'unreturned')),
	summary_item_id INTEGER REFERENCES timeline_items(item_id),
	-- 收到的内容在上下文里的位置：第一次看到它的回复请求，排在这次请求前面；还没被看到时为空。别的条目都为空（运行时设计第 5 部分「上下文里的先后」）。
	seen_request_id INTEGER REFERENCES model_requests(request_id),
	-- 收到的内容带的时间：上下文里内容编号后面的那段、写下的时刻、按哪个时区、是不是完整的时间。不带时都为空。
	time_text TEXT,
	time_at INTEGER,
	time_zone TEXT,
	time_full INTEGER CHECK (time_full IN (0, 1)),
	created_at INTEGER NOT NULL,
	CHECK ((kind = 'message') = (message_id IS NOT NULL)),
	CHECK ((kind IN ('model_output', 'tool_result')) = (request_id IS NOT NULL)),
	CHECK ((time_text IS NULL) = (time_at IS NULL) AND (time_text IS NULL) = (time_zone IS NULL) AND (time_text IS NULL) = (time_full IS NULL))
);
`;

/** v38 时间线索引，和建表 DDL 一样冻结；迁移后逐条创建。 */
const TIMELINE_INDEXES_V38 = [
	'CREATE INDEX timeline_items_member_idx ON timeline_items (member_id, item_id)',
	'CREATE UNIQUE INDEX timeline_items_content_number_idx ON timeline_items (member_id, content_number)',
	"CREATE INDEX timeline_items_context_idx ON timeline_items (member_id, item_id) WHERE context_state = 'visible'",
	'CREATE INDEX timeline_items_unplaced_idx ON timeline_items (member_id, item_id) WHERE seen_request_id IS NULL AND request_id IS NULL',
	"CREATE INDEX timeline_items_output_idx ON timeline_items (member_id, item_id) WHERE kind = 'model_output' AND json_extract(payload_json, '$.type') = 'message'",
	'CREATE INDEX timeline_items_summary_idx ON timeline_items (summary_item_id) WHERE summary_item_id IS NOT NULL',
	'CREATE INDEX timeline_items_message_idx ON timeline_items (message_id, member_id) WHERE message_id IS NOT NULL',
	'CREATE INDEX timeline_items_request_idx ON timeline_items (request_id) WHERE request_id IS NOT NULL',
	'CREATE INDEX timeline_items_seen_request_idx ON timeline_items (seen_request_id) WHERE seen_request_id IS NOT NULL',
] as const;

function assertSupportedVersion(from: number): void {
	if (from > SCHEMA_VERSION) throw new Error(`这个数据目录是更新版本的 Reman 创建的（表结构 ${from}，当前支持到 ${SCHEMA_VERSION}）`);
	if (from !== 37 && from !== 38) throw new Error(`不支持从表结构版本 ${from} 迁移到 ${SCHEMA_VERSION}`);
}

/** 迁移前把数据库复制成 .bak；WAL 先 checkpoint 到主文件，再关闭后复制。 */
function backupBeforeMigration(db: DatabaseSync, path: string): DatabaseSync {
	if (path === ':memory:') return db;
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	db.close();
	copyFileSync(path, `${path}.bak`);
	return new DatabaseSync(path);
}

/** 把 37 的库升级到 38；迁移失败由调用方关闭数据库，原文件保留。 */
function migrate37To38(db: DatabaseSync): void {
	// 重建表时要先关外键，迁移末尾用 foreign_key_check 再统一检查。
	db.exec('PRAGMA foreign_keys = OFF');
	db.exec('BEGIN');
	try {
		// 重建时间线表，让 content_number 和新建库一样是 NOT NULL、位置在 item_id 后面。
		db.exec(TIMELINE_TABLE_V38);
		const columns = TIMELINE_COLUMNS_V37.filter(column => column !== 'item_id').join(', ');
		db.exec(`
			INSERT INTO timeline_items_new (item_id, content_number, ${columns})
			SELECT item_id, ROW_NUMBER() OVER (PARTITION BY member_id ORDER BY item_id), ${columns}
			FROM timeline_items
		`);
		const missing = db.prepare('SELECT COUNT(*) AS count FROM timeline_items_new WHERE content_number IS NULL').get() as { count: number };
		if (missing.count !== 0) throw new Error(`迁移后仍有 ${missing.count} 条时间线没有内容编号`);
		db.exec('DROP TABLE timeline_items');
		db.exec('ALTER TABLE timeline_items_new RENAME TO timeline_items');
		for (const sql of TIMELINE_INDEXES_V38) db.exec(sql);

		// 旧摘要/说明的锚点从全局 item_id 换成成员内编号。摘要正文不改。
		db.exec(`
			UPDATE timeline_items
			SET payload_json = json_set(
				json_remove(payload_json, '$.anchorItemId'),
				'$.anchorContentNumber',
				(SELECT anchor.content_number FROM timeline_items anchor
					WHERE anchor.item_id = json_extract(timeline_items.payload_json, '$.anchorItemId')
						AND anchor.member_id = timeline_items.member_id)
			)
			WHERE kind IN ('summary', 'omission')
				AND json_valid(payload_json)
				AND json_extract(payload_json, '$.anchorItemId') IS NOT NULL
				AND EXISTS (
					SELECT 1 FROM timeline_items anchor
					WHERE anchor.item_id = json_extract(timeline_items.payload_json, '$.anchorItemId')
						AND anchor.member_id = timeline_items.member_id
				)
		`);
		const invalid = db.prepare(`
			SELECT COUNT(*) AS count FROM timeline_items
			WHERE kind IN ('summary', 'omission') AND (payload_json IS NULL OR json_valid(payload_json) = 0)
		`).get() as { count: number };
		const unresolved = db.prepare(`
			SELECT COUNT(*) AS count FROM timeline_items item
			WHERE item.kind IN ('summary', 'omission')
				AND json_valid(item.payload_json)
				AND json_extract(item.payload_json, '$.anchorItemId') IS NOT NULL
				AND NOT EXISTS (
					SELECT 1 FROM timeline_items anchor
					WHERE anchor.item_id = json_extract(item.payload_json, '$.anchorItemId')
						AND anchor.member_id = item.member_id
				)
		`).get() as { count: number };
		if (invalid.count !== 0 || unresolved.count !== 0) {
			console.warn(`迁移保留了 ${invalid.count} 条无法解析的摘要/说明、${unresolved.count} 条锚点无法解析的摘要/说明，原值未改动`);
		}
		const broken = db.prepare('PRAGMA foreign_key_check').all();
		if (broken.length !== 0) {
			const first = broken[0] as { table?: string; rowid?: number; parent?: string };
			throw new Error(`迁移后外键检查失败：${broken.length} 条（第一处：${first.table ?? '未知表'} rowid ${first.rowid ?? '?'} -> ${first.parent ?? '未知父表'}）`);
		}
		db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V38}`);
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

/** 把 38 的库升级到 39：只补 model_requests.started_at 索引。 */
function migrate38To39(db: DatabaseSync): void {
	db.exec('BEGIN');
	try {
		db.exec('CREATE INDEX model_requests_started_idx ON model_requests (started_at)');
		db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V39}`);
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

/**
 * SQLite 是唯一的持久事实。node:sqlite 是同步接口，运行时单进程，直接同步读写。
 * 写操作都放在 transaction 里，事件在提交后才发布。
 */
export class Database {
	private readonly db: DatabaseSync;
	private readonly events: EventHub;
	private depth = 0;
	private reading = false;
	/** 按 SQL 记下准备好的语句，同一条不用每次重新编译（每次 3–20 微秒，成员页概览这样的一次要调几百条）。最近用过的排在最后。 */
	private readonly statements = new Map<string, StatementSync>();
	/** 交给 readTransaction 回调的只读接口；回调里拿不到写入方法。 */
	private readonly readOnly: IReadOnlyDatabase = {
		get: (sql, ...params) => this.get(sql, ...params),
		all: (sql, ...params) => this.all(sql, ...params),
	};

	private constructor(db: DatabaseSync, events: EventHub) {
		this.db = db;
		this.events = events;
	}

	/** 打开数据库；旧表结构按版本升级，升级失败保留原库。传 ':memory:' 用于测试。 */
	static open(path: string, events: EventHub): Database {
		let db = new DatabaseSync(path);
		const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
		const hasTables = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1`).get() !== undefined;
		if (hasTables && version !== SCHEMA_VERSION) {
			try {
				assertSupportedVersion(version);
			} catch (error) {
				db.close();
				throw error;
			}
			// 只在不支持的版本检查通过后备份；降级打开不能覆盖上一份可回退的快照。
			db = backupBeforeMigration(db, path);
			try {
				if (version === 37) migrate37To38(db);
				migrate38To39(db);
				const migratedVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
				if (migratedVersion !== SCHEMA_VERSION) throw new Error(`迁移后表结构版本是 ${migratedVersion}，不是 ${SCHEMA_VERSION}`);
			} catch (error) {
				db.close();
				throw error;
			}
		}
		db.exec('PRAGMA foreign_keys = ON');
		if (path !== ':memory:') {
			db.exec('PRAGMA journal_mode = WAL');
			// 提交时不等写盘：默认的 FULL 每次提交约 2 毫秒，同步接口下主线程一直在等，脚本里同时调几百次工具时会卡住一秒多。
			// WAL 下 NORMAL 库不会损坏；运行时崩溃不丢数据，只有系统崩溃、断电时可能丢最后几次提交。
			db.exec('PRAGMA synchronous = NORMAL');
		}
		if (!hasTables) {
			db.exec('BEGIN');
			db.exec(SCHEMA_SQL);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
			db.exec('COMMIT');
		}
		return new Database(db, events);
	}

	get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
		return this.statement(sql).get(...params) as T | undefined;
	}

	all<T>(sql: string, ...params: SQLInputValue[]): T[] {
		return this.statement(sql).all(...params) as T[];
	}

	run(sql: string, ...params: SQLInputValue[]): { changes: number; lastId: number } {
		if (this.reading) throw new Error('只读快照里不能写入');
		const result = this.statement(sql).run(...params);
		return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
	}

	private statement(sql: string): StatementSync {
		let statement = this.statements.get(sql);
		if (statement) {
			this.statements.delete(sql);
		} else {
			statement = this.db.prepare(sql);
			if (this.statements.size >= STATEMENT_CACHE_SIZE) this.statements.delete(this.statements.keys().next().value!);
		}
		this.statements.set(sql, statement);
		return statement;
	}

	/**
	 * 一致性读取快照：BEGIN DEFERRED 读事务，不取写锁、不触发事件批次；已在写事务里时复用外层事务。
	 * 回调拿到的是只读接口，回调期间任何写入（transaction、run）都会报错，在写事务里复用时也一样。
	 */
	readTransaction<T>(fn: (reader: IReadOnlyDatabase) => T): T {
		if (this.reading) return fn(this.readOnly);
		this.reading = true;
		try {
			if (this.depth > 0) return fn(this.readOnly);
			this.db.exec('BEGIN DEFERRED');
			let committed = false;
			try {
				const result = fn(this.readOnly);
				this.db.exec('COMMIT');
				committed = true;
				return result;
			} finally {
				if (!committed) this.db.exec('ROLLBACK');
			}
		} finally {
			this.reading = false;
		}
	}

	/** 在事务里执行 fn。可以嵌套，只有最外层真正提交；fn 抛错时整体回滚、事件丢弃。 */
	transaction<T>(fn: () => T): T {
		if (this.reading) throw new Error('只读快照里不能开启写事务');
		if (this.depth > 0) {
			this.depth++;
			try {
				return fn();
			} finally {
				this.depth--;
			}
		}
		this.depth = 1;
		this.events.beginBatch();
		this.db.exec('BEGIN IMMEDIATE');
		let committed = false;
		try {
			const result = fn();
			this.db.exec('COMMIT');
			committed = true;
			return result;
		} finally {
			if (!committed) this.db.exec('ROLLBACK');
			this.depth = 0;
			this.events.endBatch(committed);
		}
	}

	close(): void {
		this.db.close();
	}
}
