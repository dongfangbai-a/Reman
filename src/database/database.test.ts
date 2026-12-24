import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventHub } from '../common/events.ts';
import { Database } from './database.ts';

function memoryDatabase(t: { after: (fn: () => void) => void }): Database {
	const db = Database.open(':memory:', new EventHub());
	t.after(() => db.close());
	return db;
}

test('只读快照：可以在写事务里复用，也可以嵌套，读到的数据一致', t => {
	const db = memoryDatabase(t);
	db.run('CREATE TABLE t (v INTEGER)');
	db.transaction(() => {
		db.run('INSERT INTO t (v) VALUES (?)', 7);
		assert.equal(db.readTransaction(reader => reader.get<{ v: number }>('SELECT v FROM t')!.v), 7);
	});
	const nested = db.readTransaction(() => db.readTransaction(reader => reader.get<{ v: number }>('SELECT v FROM t')!.v));
	assert.equal(nested, 7);
});

test('只读快照：回调抛错后回滚并复位，之后的读事务和写事务照常工作', t => {
	const db = memoryDatabase(t);
	db.run('CREATE TABLE t (v INTEGER)');
	db.run('INSERT INTO t (v) VALUES (1)');
	const internal = db as unknown as { reading: boolean };
	assert.throws(() => db.readTransaction(() => {
		throw new Error('boom');
	}), /boom/);
	assert.equal(internal.reading, false);
	assert.equal(db.readTransaction(reader => reader.get<{ count: number }>('SELECT COUNT(*) AS count FROM t')!.count), 1);
	db.transaction(() => db.run('INSERT INTO t (v) VALUES (2)'));
	assert.deepEqual(db.all<{ v: number }>('SELECT v FROM t ORDER BY v').map(row => row.v), [1, 2]);
});

test('只读快照：写事务里复用时同样禁止写入，抛错后外层事务照常提交', t => {
	const db = memoryDatabase(t);
	db.run('CREATE TABLE t (v INTEGER)');
	db.transaction(() => {
		db.run('INSERT INTO t (v) VALUES (1)');
		assert.throws(() => db.readTransaction(() => db.run('INSERT INTO t (v) VALUES (2)')), /只读快照/);
		assert.throws(() => db.readTransaction(() => db.transaction(() => undefined)), /只读快照/);
		db.run('INSERT INTO t (v) VALUES (3)');
	});
	assert.deepEqual(db.all<{ v: number }>('SELECT v FROM t ORDER BY v').map(row => row.v), [1, 3]);
});

test('只读快照里不能开启写事务，也不能直接写入，报错后连接状态仍然正常', t => {
	const db = memoryDatabase(t);
	db.run('CREATE TABLE t (v INTEGER)');
	db.run('INSERT INTO t (v) VALUES (1)');
	const internal = db as unknown as { reading: boolean };
	assert.throws(() => db.readTransaction(reader => {
		assert.equal('run' in reader, false);
		db.transaction(() => db.run('INSERT INTO t (v) VALUES (2)'));
	}), /只读快照/);
	assert.equal(internal.reading, false);
	assert.throws(() => db.readTransaction(() => db.run('INSERT INTO t (v) VALUES (2)')), /只读快照/);
	assert.equal(internal.reading, false);
	assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM t')!.count, 1);
	db.transaction(() => db.run('INSERT INTO t (v) VALUES (2)'));
	assert.equal(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM t')!.count, 2);
});
