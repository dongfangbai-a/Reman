// 只对已停止的历史评测快照使用。挂载配置仅提供目录标识，绝不直接打开其中的绝对路径。
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withSnapshot } from '../../lib/snapshot.mjs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { check, evalDir, readBatch, readJson } from '../../lib/evidence.mjs';

export function snapshotReader(root) {
	check(lstatSync(root).isDirectory(), '快照根目录不能是链接');
	const dirs = new Set(readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name));
	const used = new Set();
	return ({ task, mounts, model }) => {
		const matches = mounts?.filter(m => m.target === '/opt/reman/data');
		check(matches?.length === 1 && matches[0].type === 'bind', '试次没有唯一的数据挂载');
		const path = matches[0].source.replaceAll('\\', '/').split('/');
		const key = path.at(-1);
		check(path.at(-2) === 'tb-live' && /^[a-z0-9.-]+-fh-a[1-4][a-z]?-\d{4}-\d{4}$/.test(key)
			&& key.startsWith(`${task}-fh-`) && dirs.has(key), '没有精确对应的 tb-live 快照');
		check(!used.has(key), '快照被重复使用');
		used.add(key);
		return withSnapshot(join(root, key, 'runtime.sqlite'), db => {
			const result = db.prepare(`SELECT sum(cached_tokens) hit, sum(input_tokens-cached_tokens) miss,
				sum(output_tokens) output, count(input_tokens) completed, count(*)-count(input_tokens) unreported,
				count(*) FILTER (WHERE model = ? AND (
					(status='completed' AND typeof(input_tokens)='integer' AND typeof(cached_tokens)='integer'
					 AND typeof(output_tokens)='integer' AND input_tokens>=cached_tokens AND cached_tokens>=0 AND output_tokens>=0)
					OR (status='running' AND input_tokens IS NULL AND cached_tokens IS NULL AND output_tokens IS NULL)
				)) valid FROM model_requests`).get(model);
			const { valid, completed, unreported, hit, miss, output } = result;
			check(completed > 0 && valid === completed + unreported, '快照模型、状态或用量异常');
			return { completed, unreported, hit, miss, output };
		});
	};
}

if (import.meta.main) {
	try {
		const { values } = parseArgs({ options: { 'tb-live': { type: 'string' }, evidence: { type: 'string' }, check: { type: 'boolean' } } });
		check(values['tb-live'] && values.evidence !== '', 'timeout-usage.mjs --tb-live <静态快照目录> [--evidence <原始证据根目录>] [--check]');
		const read = snapshotReader(resolve(values['tb-live']));
		const records = [];
		const { batch, rows } = readBatch('2026-12-05', { evidence: values.evidence, timeoutUsage(info) {
			const record = { run: info.run, trial: info.trial, ...read(info) };
			records.push(record);
			return record;
		} });
		check(records.length && records.length === rows.filter(r => r.usageSource === 'model_requests').length, '须提供原始超时试次，不能使用恢复记录');
		if (values.check) {
			check(isDeepStrictEqual(records, readJson(join(evalDir, batch.timeoutUsage))), '快照与登记的用量补录不符');
			console.log(`已从静态快照逐场核对 ${records.length} 条补录。`);
		} else {
			console.log(JSON.stringify(records, null, '\t'));
		}
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
