import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { test } from 'node:test';
import { ensureHome } from './home.ts';

test('运行时进程没有 HOME 时补成用户主目录；Git Bash 里已有的不动', () => {
	const missing: NodeJS.ProcessEnv = {};
	ensureHome(missing);
	assert.equal(missing['HOME'], homedir());
	const empty: NodeJS.ProcessEnv = { HOME: '' };
	ensureHome(empty);
	assert.equal(empty['HOME'], homedir());
	const existing: NodeJS.ProcessEnv = { HOME: '/home/someone' };
	ensureHome(existing);
	assert.equal(existing['HOME'], '/home/someone');
});
