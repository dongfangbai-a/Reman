import type { RuntimeLog } from '../common/runtimeLog.ts';
import { randomUUID } from 'node:crypto';
import { copyFileSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { EventHub } from '../common/events.ts';
import { SCHEMA_SQL, SCHEMA_V40_ADDITIONS, SCHEMA_V41_ADDITIONS, SCHEMA_V42_ADDITIONS, SCHEMA_V43_ADDITIONS, SCHEMA_V44_ADDITIONS, SCHEMA_V45_ADDITIONS, SCHEMA_V46_ADDITIONS, SCHEMA_VERSION } from './schema.ts';

/** SQLite 文件身份，与表结构版本无关。只在初始化新库时写入。 */
export const REMAN_APPLICATION_ID = 0x524D414E; // RMAN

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

/** 这一步迁移的落点；不要写成 SCHEMA_VERSION，否则后续迁移会被跳过。 */
const MIGRATION_TARGET_V38 = 38;
const MIGRATION_TARGET_V39 = 39;
const MIGRATION_TARGET_V40 = 40;
const MIGRATION_TARGET_V41 = 41;
const MIGRATION_TARGET_V42 = 42;
const MIGRATION_TARGET_V43 = 43;
const MIGRATION_TARGET_V44 = 44;
const MIGRATION_TARGET_V45 = 45;
const MIGRATION_TARGET_V46 = 46;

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

export function assertSupportedVersion(from: number): void {
	if (from > SCHEMA_VERSION) throw new Error(`这个数据目录是更新版本的 Reman 创建的（表结构 ${from}，当前支持到 ${SCHEMA_VERSION}）`);
	if (from < 37) throw new Error(`不支持从表结构版本 ${from} 迁移到 ${SCHEMA_VERSION}`);
}

/** 先把 WAL 写回主文件，再原子替换起始库备份。 */
function backupBeforeMigration(db: DatabaseSync, path: string): void {
	if (path === ':memory:') return;
	const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number };
	if (checkpoint.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) throw new Error('迁移前无法完成 WAL 检查点');
	const backup = `${path}.bak`;
	const staging = `${backup}.${randomUUID()}.tmp`;
	try {
		copyFileSync(path, staging);
		renameSync(staging, backup);
	} finally {
		rmSync(staging, { force: true });
	}
}

/** 37→38：重建时间线并转换内容编号。 */
function migrate37To38(db: DatabaseSync): void {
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
	db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V38}`);
}

/** 38→39：补 model_requests.started_at 索引。 */
function migrate38To39(db: DatabaseSync): void {
	db.exec('CREATE INDEX model_requests_started_idx ON model_requests (started_at)');
	db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V39}`);
}

/** 39→40：保存前缀、记忆、终端状态和待完成的文件操作。 */
function migrate39To40(db: DatabaseSync): void {
	db.exec(SCHEMA_V40_ADDITIONS);
	db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V40}`);
}

function migrate41To42(db: DatabaseSync): void {
	db.exec(SCHEMA_V42_ADDITIONS);
	db.exec(`
		UPDATE member_states SET wake_consumed_through_item_id = seen_through_item_id;
		WITH latest AS (
			SELECT state.member_id, run.run_id, run.status,
				(SELECT MAX(seen_through_item_id) FROM model_requests WHERE run_id = run.run_id AND kind = 'response') AS requested,
				(SELECT MAX(json_extract(payload_json, '$.schedule.blockedThrough')) FROM timeline_items
					WHERE member_id = state.member_id AND kind = 'optimization' AND json_valid(payload_json)
					AND json_extract(payload_json, '$.runId') = run.run_id) AS blocked,
				(SELECT MAX(item_id) FROM timeline_items WHERE member_id = state.member_id) AS latest_item
			FROM member_states state JOIN members member ON member.member_id = state.member_id
			JOIN runs run ON run.run_id = (SELECT run_id FROM runs WHERE member_id = state.member_id AND kind = 'response' ORDER BY run_id DESC LIMIT 1)
			WHERE member.type = 'ai' AND member.purged_at IS NULL AND run.status <> 'completed'
		)
		UPDATE member_states AS state SET
			wake_consumed_through_item_id = MAX(seen_through_item_id, COALESCE(latest.requested, latest.blocked, latest.latest_item, 0), COALESCE(latest.blocked, 0)),
			legacy_wake_boundary = CASE WHEN latest.requested IS NULL AND latest.blocked IS NULL THEN COALESCE(latest.latest_item, 0) END
		FROM latest WHERE state.member_id = latest.member_id;
		UPDATE member_states SET backlog_checked_through_item_id = wake_consumed_through_item_id;
		UPDATE runs AS run SET input_through_item_id = state.wake_consumed_through_item_id
		FROM member_states AS state
		WHERE run.member_id = state.member_id AND run.kind = 'response' AND run.status <> 'completed'
			AND run.run_id = (SELECT run_id FROM runs WHERE member_id = state.member_id AND kind = 'response' ORDER BY run_id DESC LIMIT 1);
		-- 旧版正常退出和主动停止共用 stopped。保留待处理工作，交给用户确认。
		UPDATE runs AS run SET stop_reason = 'recovery_incomplete'
		FROM member_states AS state
		WHERE run.member_id = state.member_id AND run.kind = 'response' AND run.status = 'stopped'
			AND run.run_id = (SELECT run_id FROM runs WHERE member_id = state.member_id AND kind = 'response' ORDER BY run_id DESC LIMIT 1)
			AND (state.wake_consumed_through_item_id > state.seen_through_item_id OR EXISTS (
				SELECT 1 FROM model_requests AS request WHERE request.run_id = run.run_id AND request.status = 'stopped'
			) OR EXISTS (
				SELECT 1 FROM timeline_items AS item JOIN model_requests AS request ON request.request_id = item.request_id
				WHERE item.member_id = state.member_id AND item.item_id > state.seen_through_item_id
					AND item.context_state = 'visible' AND request.run_id = run.run_id
					AND (item.kind = 'tool_result' OR (item.kind = 'model_output'
						AND json_extract(CASE WHEN json_valid(item.payload_json) THEN item.payload_json END, '$.type') = 'function_call'))
			));
	`);
	db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V42}`);
}

function schemaVersion(db: DatabaseSync): number {
	return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

function checkMigratedSchema(db: DatabaseSync): void {
	const version = schemaVersion(db);
	if (version !== SCHEMA_VERSION) throw new Error(`迁移后表结构版本是 ${version}，不是 ${SCHEMA_VERSION}`);
	const broken = db.prepare('PRAGMA foreign_key_check').all();
	if (broken.length !== 0) {
		const first = broken[0] as { table?: string; rowid?: number; parent?: string };
		throw new Error(`迁移后外键检查失败：${broken.length} 条（第一处：${first.table ?? '未知表'} rowid ${first.rowid ?? '?'} -> ${first.parent ?? '未知父表'}）`);
	}
}

function migrate(db: DatabaseSync, path: string, from: number, log?: RuntimeLog): void {
	assertSupportedVersion(from);
	let step = '备份起始库';
	const version = { from, to: SCHEMA_VERSION };
	log?.write('database.migration.started', version);
	try {
		backupBeforeMigration(db, path);
		step = '开启事务';
		if (from === 37) db.exec('PRAGMA foreign_keys = OFF');
		db.exec('BEGIN IMMEDIATE');
		if (from === 37) {
			step = '37→38';
			migrate37To38(db);
		}
		if (from <= 38) {
			step = '38→39';
			migrate38To39(db);
		}
		if (from <= 39) {
			step = '39→40';
			migrate39To40(db);
		}
		if (from <= 40) {
			step = '40→41';
			db.exec(SCHEMA_V41_ADDITIONS);
			db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V41}`);
		}
		if (from <= 41) {
			step = '41→42';
			migrate41To42(db);
		}
		if (from <= 42) {
			step = '42→43';
			db.exec(SCHEMA_V43_ADDITIONS);
			db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V43}`);
		}
		if (from <= 43) {
			step = '43→44';
			db.exec(SCHEMA_V44_ADDITIONS);
			db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V44}`);
		}
		if (from <= 44) {
			step = '44→45';
			db.exec(SCHEMA_V45_ADDITIONS);
			db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V45}`);
		}
		step = '45→46';
		db.exec(SCHEMA_V46_ADDITIONS);
		db.exec(`PRAGMA user_version = ${MIGRATION_TARGET_V46}`);
		step = '最终校验';
		checkMigratedSchema(db);
		step = '提交';
		db.exec('COMMIT');
		log?.write('database.migration.completed', version);
	} catch (error) {
		log?.write('database.migration.failed', version);
		if (db.isTransaction) db.exec('ROLLBACK');
		throw new Error(`数据库迁移失败（${step}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
	} finally {
		enableForeignKeys(db);
	}
}

function assertInitializedReman(db: DatabaseSync, version: number): void {
	if (db.prepare('PRAGMA application_id').get()?.['application_id'] !== REMAN_APPLICATION_ID) throw new Error('数据库缺少 Reman 标记或标记不符');
	if (version === 0 || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'members'").get()) {
		throw new Error('Reman 数据库未初始化，不能用 start 建库');
	}
	assertSupportedVersion(version);
}

function enableForeignKeys(db: DatabaseSync): void {
	db.exec('PRAGMA foreign_keys = ON');
	if (db.prepare('PRAGMA foreign_keys').get()?.['foreign_keys'] !== 1) throw new Error('无法重新启用数据库外键约束');
}

/**
 * SQLite 是唯一的持久事实。node:sqlite 是同步接口，运行时单进程，直接同步读写。
 * 写操作都放在 transaction 里，事件在提交后才发布。
 */
export class Database {
	private readonly db: DatabaseSync;
	private readonly events: EventHub;
	private depth = 0;
	private transactionEffects: { commit: (() => void)[]; rollback: (() => void)[] } | undefined;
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

	/** 持有数据目录锁时，以 SQLite 当前视图检查身份、表结构和版本；不迁移、不初始化。 */
	static assertExistingReman(path: string): void {
		const db = new DatabaseSync(path, { readOnly: true });
		try { assertInitializedReman(db, schemaVersion(db)); }
		finally { db.close(); }
	}

	/** 打开数据库；旧表结构按版本升级，升级失败保留原库。传 ':memory:' 用于测试。 */
	static open(path: string, events: EventHub, log?: RuntimeLog, existingRemanOnly = false): Database {
		const target = existingRemanOnly ? pathToFileURL(path) : path;
		// mode=rw 不带 SQLite 的 CREATE 标记，即使预检后文件消失也不会重新建库。
		if (target instanceof URL) target.searchParams.set('mode', 'rw');
		const db = new DatabaseSync(target);
		try {
			const version = schemaVersion(db);
			const hasTables = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1`).get() !== undefined;
			const isNew = !hasTables && version === 0;
			if (existingRemanOnly) assertInitializedReman(db, version);
			if (!isNew && version !== SCHEMA_VERSION) migrate(db, path, version, log);
			enableForeignKeys(db);
			if (isNew) {
				// 新库的身份和初始版本必须先提交到主文件，CLI 识别时不打开 WAL。
				if (path !== ':memory:') db.exec('PRAGMA journal_mode = DELETE');
				db.exec('BEGIN IMMEDIATE');
				db.exec(SCHEMA_SQL);
				db.exec(`PRAGMA application_id = ${REMAN_APPLICATION_ID}`);
				db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
				db.exec('COMMIT');
			}
			if (path !== ':memory:') {
				db.exec('PRAGMA journal_mode = WAL');
				// WAL 下 NORMAL 不在每次提交时同步写盘，避免阻塞运行时主线程。
				db.exec('PRAGMA synchronous = NORMAL');
			}
			return new Database(db, events);
		} catch (error) {
			db.close();
			throw error;
		}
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

	get inTransaction(): boolean {
		return this.depth > 0;
	}

	get hasWriteTransaction(): boolean {
		return this.depth > 0 && this.db.isTransaction;
	}

	/** 在发布事务事件前更新进程内状态；回滚时只执行清理。 */
	afterCommit(commit: () => void, rollback?: () => void): void {
		if (!this.transactionEffects) {
			commit();
			return;
		}
		this.transactionEffects.commit.push(commit);
		if (rollback) this.transactionEffects.rollback.push(rollback);
	}

	/** 嵌套写入共用最外层事务，事务成功后先完成提交回调，再发布事件。 */
	transaction<T>(fn: () => T): T {
		if (this.reading) throw new Error('只读快照里不能开启写事务');
		if (this.depth > 0) return fn();
		this.db.exec('BEGIN IMMEDIATE');
		this.depth = 1;
		const effects = { commit: [] as (() => void)[], rollback: [] as (() => void)[] };
		this.transactionEffects = effects;
		this.events.beginBatch();
		let committed = false;
		let publish = false;
		try {
			let result: T;
			try {
				result = fn();
				this.db.exec('COMMIT');
				committed = true;
			} finally {
				this.depth = 0;
				this.transactionEffects = undefined;
			}
			const failures: unknown[] = [];
			for (const commit of effects.commit) {
				try {
					commit();
				} catch (error) {
					failures.push(error);
				}
			}
			if (failures.length > 0) throw failures[0];
			publish = true;
			return result;
		} finally {
			try {
				if (!committed) {
					if (this.db.isTransaction) this.db.exec('ROLLBACK');
					for (const rollback of effects.rollback.reverse()) rollback();
				}
			} finally {
				this.events.endBatch(publish);
			}
		}
	}

	close(): void {
		this.db.close();
	}
}
