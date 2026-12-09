#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function fail(message) {
	console.error(message);
	process.exitCode = 1;
}

function usage() {
	return [
		'用法：node scripts/test-event-route.mjs --event-routes-dir <event-routes 目录> --route <路由名>',
		'      node scripts/test-event-route.mjs --event-routes-dir <event-routes 目录> --code <路由文件> [--source <来源>] [--limit <数量>]',
	].join('\n');
}

function format(results) {
	if (!Array.isArray(results) || results.length === 0) return '事件日志中尚无该路由所处理来源的事件';
	return results.map(result => {
		const lines = [`[${result.time}] ${result.source}：${result.content}`];
		if (result.error !== null) {
			lines.push(`执行出错：${result.error}`);
		} else if (result.deliveries.length === 0) {
			lines.push('不投递');
		} else {
			lines.push(...result.deliveries.map(delivery => `- ${delivery}`));
		}
		if (result.logs.length > 0) lines.push('console 输出：', ...result.logs);
		return lines.join('\n');
	}).join('\n\n');
}

async function main() {
	const { values } = parseArgs({
		options: {
			'event-routes-dir': { type: 'string' },
			route: { type: 'string' },
			code: { type: 'string' },
			source: { type: 'string' },
			limit: { type: 'string' },
		},
	});
	const eventRoutesDirectory = values['event-routes-dir'];
	if (!eventRoutesDirectory) return fail(usage());
	const route = values.route;
	const codeFile = values.code;
	if ((route === undefined) === (codeFile === undefined)) return fail('route 和 code 须提供其中一个\n\n' + usage());
	const limit = values.limit === undefined ? DEFAULT_LIMIT : Number(values.limit);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return fail(`limit 须为 1 到 ${MAX_LIMIT} 的整数`);

	const connectionFile = join(eventRoutesDirectory, '.trial.json');
	let connection;
	try {
		connection = JSON.parse(await readFile(connectionFile, 'utf8'));
	} catch {
		return fail(`读取不到试运行连接文件：${connectionFile}；请确认运行时正在运行`);
	}
	const port = connection.port;
	const token = connection.token;
	if (typeof port !== 'number' || typeof token !== 'string' || !token) return fail(`试运行连接文件有误：${connectionFile}`);

	let code;
	if (codeFile !== undefined) {
		try {
			code = await readFile(codeFile, 'utf8');
		} catch (error) {
			return fail(`读取不到路由文件：${codeFile}（${error instanceof Error ? error.message : String(error)}）`);
		}
	}
	const body = {
		...(route === undefined ? { code } : { route }),
		...(values.source === undefined ? {} : { source: values.source }),
		limit,
	};
	let response;
	try {
		response = await fetch(`http://127.0.0.1:${port}/v1/external/trial`, {
			method: 'POST',
			headers: { 'X-Reman-Trial-Token': token, 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		});
	} catch (error) {
		return fail(`请求运行时失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const text = await response.text();
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		return fail(`运行时返回了无法解析的内容（HTTP ${response.status}）：${text.slice(0, 300)}`);
	}
	if (!response.ok) return fail(payload?.error?.message ?? `运行时返回 HTTP ${response.status}`);
	console.log(format(payload.results));
}

await main();
