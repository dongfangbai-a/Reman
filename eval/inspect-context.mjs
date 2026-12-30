// TB / PB 共用的单场诊断；仅分析明确提供的本地记录，不按目录名猜测试次，不参与正式成绩计算。
import { createReadStream, lstatSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { check } from './lib/evidence.mjs';
import { withSnapshot } from './lib/snapshot.mjs';

function length(input, read = 0, write = 0) {
	if (![input, read, write].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
	return input + read + write;
}

function analyze(series) {
	let before = null, peak = null, samples = 0, gaps = 0;
	const drops = [];
	for (const n of series) {
		if (n === null) {
			gaps++;
		} else {
			samples++;
			peak = Math.max(peak ?? 0, n);
			if (before !== null && before - n > 50_000 && before - n > before * 0.4) drops.push({ before, after: n });
		}
		before = n;
	}
	return { samples, gaps, peak, estimatedCompactions: samples ? drops.length : null, drops };
}

export async function inspect(agent, file) {
	if (agent === 'reman') {
		return withSnapshot(file, db => {
			const { requests, start, end } = db.prepare('SELECT count(*) requests, min(started_at) start, max(ended_at) end FROM model_requests').get();
			const series = db.prepare("SELECT input_tokens FROM model_requests WHERE kind='response' ORDER BY started_at, rowid").iterate();
			return { requests, spanSeconds: start == null || end == null ? null : (end - start) / 1000,
				...analyze(Iterator.from(series).map(row => length(row.input_tokens))) };
		});
	}
	check(['cc', 'dsh'].includes(agent) && lstatSync(file).isFile(), '需要 cc / dsh 的普通事件文件');
	const messages = new Map();
	let index = 0;
	for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
		let event;
		try { event = JSON.parse(line); } catch { continue; }
		if (agent === 'cc' && event?.type === 'assistant' && event.message?.id) {
			const { id, usage: u } = event.message;
			const n = length(u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens);
			// 流式重复事件按 ID 更新原位置，不能用相同的 Token 长度定位。
			if (!messages.has(id) || (n !== null && n > (messages.get(id) ?? -1))) messages.set(id, n);
		} else if (agent === 'dsh' && event?.type === 'status' && event.phase === 'step_end') {
			const { turn, step, usage: u } = event;
			const key = [turn, step].every(Number.isSafeInteger) ? `${turn}:${step}` : index++;
			messages.set(key, length(u?.inputTokens, u?.cacheReadTokens, u?.cacheWriteTokens));
		}
	}
	return analyze(messages.values());
}

if (import.meta.main) {
	try {
		const { values, positionals } = parseArgs({ options: { agent: { type: 'string' } }, allowPositionals: true });
		check(values.agent && positionals.length, 'inspect-context.mjs --agent reman|cc|dsh <快照或事件文件> [...]');
		for (const file of positionals) console.log(JSON.stringify({ file, ...await inspect(values.agent, file) }));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
