import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, type ReadStream } from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeDirectories } from '../dataDirectory.ts';
import { Runtime } from '../runtime.ts';
import { Describer } from '../runs/describe.ts';
import type { IMemberActivity } from '../runs/runs.ts';
import type { IModelClient, IModelRequest, IModelResponse } from '../models/client.ts';
import { ModelConfig, type IModelList } from '../models/config.ts';
import type { ContextSnapshots } from '../runs/snapshots.ts';
import { addAi, isCompaction, isolateHome, temporaryDirectory, testModels, testRuntime, testSubMemberModels } from '../testing.ts';
import { sendLocalFile } from './files.ts';
import { RuntimeServer } from './server.ts';

test('客户端中途断开（手机退到后台、隧道重置）不算运行时的错，之后照旧能服务', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const port = await server.listen();
	t.after(async () => {
		await server.close();
		await runtime.close();
	});

	// 请求头写完、body 只发一半就掐掉：Node 会抛 ECONNRESET / aborted。
	await new Promise<void>(resolve => {
		const socket = connect(port, '127.0.0.1', () => {
			socket.write('POST /v1/members HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"type":');
			setTimeout(() => {
				socket.destroy();
				resolve();
			}, 100);
		});
		socket.on('error', () => {});
	});
	// SSE 也一样：连上就断。
	await new Promise<void>(resolve => {
		const socket = connect(port, '127.0.0.1', () => {
			socket.write('GET /v1/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret\r\n\r\n');
			setTimeout(() => {
				socket.destroy();
				resolve();
			}, 100);
		});
		socket.on('error', () => {});
	});

	// 断开之后运行时照旧服务（上面的错误如果变成了未捕获异常，这里会挂）。
	const state = await fetch(`http://127.0.0.1:${port}/v1/state`, { headers: { Authorization: 'Bearer secret' } });
	assert.equal(state.status, 200);
});

test('用量接口：没有请求时是零，按成员过滤，成员不存在、参数不是整数要报错', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const call = (query: string) => fetch(`${base}/v1/usage${query}`, { headers: { Authorization: 'Bearer secret' } });

	const empty = await call('');
	assert.equal(empty.status, 200);
	assert.deepEqual(await empty.json(), { usage: { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0, failedRequests: 0, since: null, until: null, groups: [] } });

	const human = runtime.members.createHuman('张三');
	assert.equal((await call(`?memberId=${human.memberId}`)).status, 200);
	assert.equal((await call(`?memberId=${human.memberId}&since=1000&until=2000`)).status, 200);
	assert.equal((await call('?memberId=M_NOPE')).status, 404);
	assert.equal((await call('?since=昨天')).status, 400);
	assert.equal((await call('?groupBy=member')).status, 200);
	assert.equal((await call('?groupBy=day')).status, 400);

	const window = await (await call('?since=1000&until=2000')).json() as { usage: { since: number; until: number } };
	assert.deepEqual([window.usage.since, window.usage.until], [1000, 2000]);
});

test('用量看板接口：范围/时区/粒度校验，空库 all 返回空趋势和 day', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const call = (query: string) => fetch(`${base}/v1/usage/overview${query}`, { headers: { Authorization: 'Bearer secret' } });

	const all = await call('?range=all&timeZone=America%2FChicago');
	assert.equal(all.status, 200);
	const body = await all.json() as { usage: Record<string, any> };
	assert.equal(body.usage['range'], 'all');
	assert.equal(body.usage['granularity'], 'day');
	assert.deepEqual(body.usage['series'], []);
	assert.equal(body.usage['previous'], null);
	assert.deepEqual(body.usage['byKind'].map((item: { key: string }) => item.key), ['response', 'optimization']);
	assert.deepEqual(body.usage['totals'], { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, inputReports: 0, cachedReports: 0, outputReports: 0, failedRequests: 0 });

	const week = await call('?range=7d&timeZone=America%2FChicago&granularity=year');
	assert.equal(week.status, 200);
	const weekBody = await week.json() as { usage: { granularity: string; series: unknown[]; previous: unknown } };
	assert.equal(weekBody.usage.granularity, 'year');
	assert.equal(weekBody.usage.series.length, 1);
	assert.notEqual(weekBody.usage.previous, null);

	assert.equal((await call('?range=90d&timeZone=America%2FChicago')).status, 400);
	assert.equal((await call('?range=7d')).status, 400);
	assert.equal((await call('?range=7d&timeZone=Mars%2FBase')).status, 400);
	assert.equal((await call('?range=7d&timeZone=America%2FChicago&granularity=minute')).status, 400);

	// 今天和 24 小时默认按小时分桶。
	const hours = await call('?range=24h&timeZone=America%2FChicago');
	assert.equal(hours.status, 200);
	const hoursBody = await hours.json() as { usage: { range: string; granularity: string; series: unknown[] } };
	assert.equal(hoursBody.usage.range, '24h');
	assert.equal(hoursBody.usage.granularity, 'hour');
	assert.equal(hoursBody.usage.series.length, 24);
	const today = await call('?range=today&timeZone=America%2FChicago');
	assert.equal(today.status, 200);
	assert.equal((await today.json() as { usage: { range: string; granularity: string } }).usage.range, 'today');
});

test('网页端：静态文件不要认证，令牌换 Cookie 后靠 Cookie 访问接口，Cookie 认证的修改请求要同源', async t => {
	const web = join(temporaryDirectory(t), 'dist');
	mkdirSync(join(web, 'assets'), { recursive: true });
	writeFileSync(join(web, 'index.html'), '<html>首页</html>');
	writeFileSync(join(web, 'assets', 'app.js'), 'console.log(1)');
	writeFileSync(join(web, 'assets', 'office-worker.mjs'), 'export {}');
	writeFileSync(join(web, 'assets', 'parser.wasm'), Buffer.from([0, 97, 115, 109]));
	writeFileSync(join(web, 'notices.txt'), 'MIT License');
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret', web);
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});

	assert.equal(await (await fetch(`${base}/chat/group/G_1`)).text(), '<html>首页</html>');
	assert.equal((await fetch(`${base}/assets/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
	assert.equal((await fetch(`${base}/assets/office-worker.mjs`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
	assert.equal((await fetch(`${base}/assets/parser.wasm`)).headers.get('content-type'), 'application/wasm');
	assert.equal((await fetch(`${base}/notices.txt`)).headers.get('content-type'), 'text/plain; charset=utf-8');
	assert.equal((await fetch(`${base}/v1/members`)).status, 401);

	const session = await fetch(`${base}/v1/session`, { method: 'POST', headers: { Authorization: 'Bearer secret' } });
	const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
	assert.match(session.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
	assert.equal((await fetch(`${base}/v1/members`, { headers: { Cookie: cookie } })).status, 200);

	const create = (origin: string) => fetch(`${base}/v1/members`, {
		method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'human', name: '张三' }),
	});
	assert.equal((await create('http://evil.example')).status, 403);
	assert.equal((await create(base)).status, 200);

	// 成员浏览器发来的（带标记头，包括经过开发服务器转发的）、用别的域名解析到本机来访问的，一律拒绝，静态文件也一样。
	assert.equal(runtime.serverPort, Number(new URL(base).port));
	const get = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
		request(`${base}/v1/members`, { headers: { Authorization: 'Bearer secret', ...headers } }, response => {
			response.resume();
			resolve(response.statusCode!);
		}).on('error', reject).end();
	});
	assert.equal(await get({}), 200);
	assert.equal(await get({ Host: `localhost:5173` }), 200);
	assert.equal(await get({ 'X-Reman-Member-Browser': '1' }), 403);
	assert.equal(await get({ Host: `127.0.0.1.nip.io:${new URL(base).port}` }), 403);
	assert.equal((await fetch(`${base}/`, { headers: { 'X-Reman-Member-Browser': '1' } })).status, 403);
});

test('网页端：会话 Cookie 名带端口，同一主机不同端口的运行时互不覆盖', async t => {
	const runtimeA = testRuntime(t);
	const runtimeB = testRuntime(t);
	const serverA = new RuntimeServer(runtimeA, 'secret-a');
	const serverB = new RuntimeServer(runtimeB, 'secret-b');
	const portA = await serverA.listen();
	const portB = await serverB.listen();
	t.after(async () => {
		await serverA.close();
		await serverB.close();
		await runtimeA.close();
		await runtimeB.close();
	});
	const baseA = `http://127.0.0.1:${portA}`;
	const baseB = `http://127.0.0.1:${portB}`;
	const login = async (base: string, secret: string) => {
		const response = await fetch(`${base}/v1/session`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
		return response.headers.get('set-cookie')!.split(';')[0]!;
	};
	const cookieA = await login(baseA, 'secret-a');
	const cookieB = await login(baseB, 'secret-b');
	assert.equal(cookieA.split('=')[0], `reman_token_${portA}`);
	assert.equal(cookieB.split('=')[0], `reman_token_${portB}`);

	// 浏览器按主机名带 Cookie，不按端口：两个端口都会收到两个 Cookie，各自只认带自己端口名的那个。
	const both = `${cookieA}; ${cookieB}`;
	assert.equal((await fetch(`${baseA}/v1/members`, { headers: { Cookie: both } })).status, 200);
	assert.equal((await fetch(`${baseB}/v1/members`, { headers: { Cookie: both } })).status, 200);
	assert.equal((await fetch(`${baseA}/v1/members`, { headers: { Cookie: cookieB } })).status, 401);
	assert.equal((await fetch(`${baseB}/v1/members`, { headers: { Cookie: cookieA } })).status, 401);
	// 升级前留下的无端口 Cookie：值对得上当前运行时仍认，对不上就不行。
	assert.equal((await fetch(`${baseA}/v1/members`, { headers: { Cookie: 'reman_token=secret-a' } })).status, 200);
	assert.equal((await fetch(`${baseB}/v1/members`, { headers: { Cookie: 'reman_token=secret-a' } })).status, 401);
});

test('时间线接口往前翻页，消息条目带内容；成员状态一次查全部', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安', { directMessage: 'all' });
	for (const text of ['一', '二', '三']) runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, text);
	const get = async (path: string): Promise<any> => (await fetch(`${base}${path}`, { headers: { Authorization: 'Bearer secret' } })).json();

	const latest = await get(`/v1/members/${ai.memberId}/timeline?before=${Number.MAX_SAFE_INTEGER}&limit=2`);
	assert.deepEqual(latest.items.map((item: { message: { text: string } }) => item.message.text), ['二', '三']);
	const older = await get(`/v1/members/${ai.memberId}/timeline?before=${latest.items[0].itemId}`);
	assert.deepEqual(older.items.map((item: { message: { text: string } }) => item.message.text), ['一']);
	// 收到的内容带着时间时有 time，不带时没有这一项。
	assert.deepEqual(Object.keys(older.items[0].time).sort(), ['at', 'full', 'text', 'timeZone']);
	assert.equal(older.items[0].time.full, true);
	assert.deepEqual(latest.items.map((item: object) => 'time' in item), [false, false]);
	// 运行时还没开始调度（未 runs.start）：三条消息还没人处理 → state 是 pending（有会唤醒它的内容），但没在运行。
	assert.deepEqual((await get('/v1/member-states')).states, [{ memberId: ai.memberId, state: 'pending', status: 'idle', error: null, activity: null, scheduledRetry: null, retry: { runId: null, canRetry: false, canSchedule: false, problem: '运行时尚未开始调度' } }]);
});

test('暂停的成员手动压缩时，成员状态按运行中报并带着整理上下文的活动，结束后回到已暂停', async t => {
	let release: (() => void) | undefined;
	const client: IModelClient = {
		async respond(request, signal) {
			// 普通回复立刻返回；压缩请求卡住，看运行中的状态。
			if (!isCompaction(request)) return { output: [], usage: undefined };
			return await new Promise<IModelResponse>((resolve, reject) => {
				release = () => resolve({ output: [], usage: undefined });
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake', contextWindow: 200_000 }]), modelClient: client });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		release?.();
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安', { directMessage: 'all' });
	const get = async (path: string): Promise<any> => (await fetch(`${base}${path}`, { headers: { Authorization: 'Bearer secret' } })).json();
	runtime.runs.start();
	// 暂停时收消息不运行；恢复跑一轮攒够历史后再暂停，手动压缩是暂停时能发起的运行。
	runtime.runs.pause(ai.memberId);
	for (let index = 0; index < 33; index++) runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, `第${index}条 ${'讨论'.repeat(1000)}`);
	runtime.runs.resume(ai.memberId);
	await runtime.runs.idle();
	runtime.runs.pause(ai.memberId);
	assert.deepEqual((await get('/v1/member-states')).states.map((state: any) => [state.status, state.activity]), [['paused', null]]);

	runtime.runs.optimize(ai.memberId);
	const deadline = Date.now() + 5000;
	while (!release) {
		assert.ok(Date.now() < deadline, '5 秒内没有开始压缩请求');
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	const running = (await get('/v1/member-states')).states[0];
	assert.equal(running.status, 'running');
	assert.equal(running.activity.phase, 'optimizing');

	// 再暂停一次中止压缩：回到已暂停，没有活动。
	runtime.runs.pause(ai.memberId);
	await runtime.runs.idle();
	assert.deepEqual((await get('/v1/member-states')).states.map((state: any) => [state.status, state.activity]), [['paused', null]]);
});

test('「还有没有活」的接口：空闲的成员是 settled，成员不存在 404，参数不合法 400', async t => {
	// 这个用例等 sinceVersion 超时：要真实时钟，testRuntime 默认的固定时间永远到不了 deadline。
	const runtime = testRuntime(t, { now: Date.now });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安');
	const request = async (path: string) => {
		const response = await fetch(`${base}${path}`, { headers: { Authorization: 'Bearer secret' } });
		return { status: response.status, body: await response.json() as any };
	};

	const idle = await request(`/v1/members/${ai.memberId}/work`);
	assert.equal(idle.status, 200);
	assert.deepEqual([idle.body.work.settled, idle.body.work.busy, idle.body.work.status], [true, false, 'idle']);
	assert.deepEqual([idle.body.work.state, idle.body.work.quiescent], ['quiescent', true]);
	// 长轮询：已经停下来的，立刻返回。
	const waited = await request(`/v1/members/${ai.memberId}/work/wait?quietMs=100&timeoutMs=5000`);
	assert.equal(waited.body.work.settled, true);
	// sinceVersion：version 没变就等到超时，快照还是空闲但 version 没变。
	const timedOut = await request(`/v1/members/${ai.memberId}/work/wait?sinceVersion=${idle.body.work.version}&timeoutMs=1000`);
	assert.deepEqual([timedOut.body.work.quiescent, timedOut.body.work.version], [true, idle.body.work.version]);
	assert.equal((await request('/v1/members/M_NOPE0/work')).status, 404);
	assert.equal((await request(`/v1/members/${ai.memberId}/work?quietMs=abc`)).status, 400);
	// sinceVersion：不是整数报 400；负数按 0（version 0 的成员没有比它大，等到超时，不算错）。
	assert.equal((await request(`/v1/members/${ai.memberId}/work/wait?sinceVersion=abc`)).status, 400);
	assert.equal((await request(`/v1/members/${ai.memberId}/work/wait?sinceVersion=1.5`)).status, 400);
	const negative = await request(`/v1/members/${ai.memberId}/work/wait?sinceVersion=-5&timeoutMs=1000`);
	assert.equal(negative.status, 200);
	assert.deepEqual([negative.body.work.quiescent, negative.body.work.version], [true, idle.body.work.version]);
});

test('缓存过期前整理的接口：查状态、改设置写回 member.json；写错时 400；真人不能设', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安');
	const human = runtime.members.createHuman('张三');
	const call = async (method: string, memberId: string, body?: object) => {
		const response = await fetch(`${base}/v1/members/${memberId}/idle-compaction`, {
			method, headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() as any };
	};
	const file = () => JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8'));

	// 运行时启动后还没运行过：没有机会。
	const initial = await call('GET', ai.memberId);
	assert.equal(initial.status, 200);
	assert.deepEqual(initial.body.idleCompaction, { enabled: false, tokens: 200_000, idleMinutes: 25, chance: false, idleSince: null, outcome: null });

	const saved = await call('PUT', ai.memberId, { enabled: true, tokens: 350_000, idleMinutes: 30 });
	assert.equal(saved.status, 200);
	assert.deepEqual(saved.body.member.idleCompaction, { enabled: true, tokens: 350_000, idleMinutes: 30 });
	assert.deepEqual(file(), { idleCompaction: { enabled: true, tokens: 350_000, idleMinutes: 30 } });
	// 阈值和空闲时间可以不写。
	const minimal = await call('PUT', ai.memberId, { enabled: true });
	assert.deepEqual(minimal.body.member.idleCompaction, { enabled: true, tokens: 200_000, idleMinutes: 25 });
	assert.deepEqual((await call('GET', ai.memberId)).body.idleCompaction, { enabled: true, tokens: 200_000, idleMinutes: 25, chance: false, idleSince: null, outcome: null });

	const bad = await call('PUT', ai.memberId, { enabled: true, tokens: -1 });
	assert.equal(bad.status, 400);
	assert.match(bad.body.error.message, /idleCompaction.tokens 必须是 80000 到 1000000 的整数/);
	assert.deepEqual(file(), { idleCompaction: { enabled: true, tokens: 200_000, idleMinutes: 25 } });
	assert.equal((await call('PUT', human.memberId, { enabled: true })).status, 400);
	assert.equal((await call('GET', 'M_NOPE0')).status, 404);
});

test('更新重启确认：列出正在请求模型的成员，屏障暂停新运行，取消后恢复，旧快照不能确认', async t => {
	// 这个用例会起一个真的终端（cwd 是用户主目录）：HOME 指到临时目录，不让 bash 写用户的历史文件。
	isolateHome(t);
	const releases: (() => void)[] = [];
	const client: IModelClient = {
		async respond(_request, signal) {
			return await new Promise<IModelResponse>((resolve, reject) => {
				releases.push(() => resolve({ output: [], usage: undefined }));
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		},
	};
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }]), modelClient: client });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		for (const release of releases.splice(0)) release();
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安', { directMessage: 'all' });
	const call = async (path: string, method = 'GET', body?: object) => {
		const response = await fetch(`${base}${path}`, {
			method,
			headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() as any };
	};
	const waitForRequest = async () => {
		const deadline = Date.now() + 5000;
		while (releases.length === 0) {
			assert.ok(Date.now() < deadline, '5 秒内没有开始新的模型请求');
			await new Promise(resolve => setTimeout(resolve, 5));
		}
	};

	runtime.runs.start();
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '第一条');
	await waitForRequest();
	const terminal = runtime.terminals.create(null, homedir());

	const preview = await call('/v1/desktop/restart-intent', 'POST');
	assert.equal(preview.status, 200);
	assert.equal(preview.body.snapshot.busy, true);
	assert.deepEqual(preview.body.snapshot.members.map((member: any) => [member.memberId, member.name, member.phase, member.waitingApproval]), [
		[ai.memberId, '沈安', 'model', false],
	]);
	assert.deepEqual(preview.body.snapshot.tasks, []);
	assert.deepEqual(preview.body.snapshot.terminals.map((terminal: any) => [terminal.terminalId, terminal.cwd, terminal.controller, terminal.createdBy]), [
		[terminal.terminalId, homedir(), 'user', null],
	]);
	const snapshotId = preview.body.snapshot.snapshotId as string;

	// 屏障期间收到的消息照常入队，但不开始新的运行。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '第二条');
	releases.shift()!();
	await runtime.runs.idle();
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(releases.length, 0);

	// 选「稍后」：取消屏障，排队的工作重新开始。
	assert.equal((await call('/v1/desktop/restart-intent', 'DELETE')).status, 200);
	await waitForRequest();
	releases.shift()!();
	await runtime.runs.idle();

	// 当前快照可以确认；重新打开后旧快照不能再用。
	const first = await call('/v1/desktop/restart-intent', 'POST');
	const firstId = first.body.snapshot.snapshotId as string;
	assert.equal((await call('/v1/desktop/restart-intent/confirm', 'POST', { snapshotId: firstId })).status, 200);
	const second = await call('/v1/desktop/restart-intent', 'POST');
	assert.notEqual(second.body.snapshot.snapshotId, firstId);
	const stale = await call('/v1/desktop/restart-intent/confirm', 'POST', { snapshotId: firstId });
	assert.equal(stale.status, 400);
	assert.match(stale.body.error.message, /重启确认已过期/);
	// 旧快照的确认被拒，但不能把当前这次确认也取消掉。
	runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '第三条');
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(releases.length, 0);
	assert.equal((await call('/v1/desktop/restart-intent', 'DELETE')).status, 200);
	await waitForRequest();
	releases.shift()!();
	await runtime.runs.idle();
});

test('事件流重连时从 Last-Event-ID 接着补发，地址里旧的 after 不算', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	const abort = new AbortController();
	t.after(async () => {
		abort.abort();
		await server.close();
		await runtime.close();
	});
	for (let index = 0; index < 3; index++) runtime.events.emit({ type: 'memberSections.changed' });
	const { epoch } = runtime.events;
	const response = await fetch(`${base}/v1/events?after=${epoch}:1`, {
		headers: { Authorization: 'Bearer secret', 'Last-Event-ID': `${epoch}:2` }, signal: abort.signal,
	});
	const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
	let received = '';
	while (!received.includes(`id: ${epoch}:3\n`)) received += (await reader.read()).value ?? '';
	assert.ok(!received.includes(`id: ${epoch}:2\n`));
});

test('事件流连上时先发成员现在在做的事和流式输出到目前为止的内容；重试从头算，运行结束就不再发', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	const abort = new AbortController();
	t.after(async () => {
		abort.abort();
		await server.close();
		await runtime.close();
	});
	const events = runtime.events;
	const activity = { phase: 'requesting', since: 1 } as unknown as IMemberActivity;
	const delta = (attempt: number, kind: 'text' | 'reasoning', text: string) => events.delta({ type: 'run.delta', memberId: 'M_A', runId: 1, requestId: 5, attempt, kind, delta: text });
	events.delta({ type: 'member.activity', memberId: 'M_A', activity });
	delta(1, 'text', '旧的');
	delta(2, 'reasoning', '先想');
	delta(2, 'reasoning', '一想');
	delta(2, 'text', '答');
	assert.deepEqual(events.current(), [
		{ type: 'member.activity', memberId: 'M_A', activity },
		{ type: 'run.delta', memberId: 'M_A', runId: 1, requestId: 5, attempt: 2, kind: 'reasoning', delta: '先想一想' },
		{ type: 'run.delta', memberId: 'M_A', runId: 1, requestId: 5, attempt: 2, kind: 'text', delta: '答' },
	]);

	const response = await fetch(`${base}/v1/events`, { headers: { Authorization: 'Bearer secret' }, signal: abort.signal });
	const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
	let received = '';
	while (!received.includes('"delta":"答"')) received += (await reader.read()).value ?? '';
	assert.ok(received.indexOf('event: member.activity') < received.indexOf('"delta":"先想一想"'));

	events.delta({ type: 'member.activity', memberId: 'M_A', activity: null });
	assert.deepEqual(events.current(), []);
});

test('事件流：空闲时连上也马上收到响应头；不读的连接积压超过上限就断开', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret', undefined, 64 * 1024);
	const port = await server.listen();
	const abort = new AbortController();
	t.after(async () => {
		abort.abort();
		await server.close();
		await runtime.close();
	});
	const started = Date.now();
	await fetch(`http://127.0.0.1:${port}/v1/events`, { headers: { Authorization: 'Bearer secret' }, signal: abort.signal });
	assert.ok(Date.now() - started < 5000);

	// 收到响应头后先不读，攒够了再接着读：读完已经发出来的就结束，说明运行时断开了。
	const response = await new Promise<IncomingMessage>(resolve => {
		const stuck = request({ host: '127.0.0.1', port, path: '/v1/events', headers: { Authorization: 'Bearer secret' } }, resolve);
		stuck.end();
	});
	response.pause();
	const chunk = '字'.repeat(10_000);
	for (let index = 0; index < 1000; index++) {
		runtime.events.delta({ type: 'run.delta', memberId: 'M_A', runId: 1, requestId: 1, attempt: 1, kind: 'text', delta: chunk });
		await new Promise(resolve => setImmediate(resolve));
	}
	const ended = new Promise(resolve => response.on('close', resolve));
	response.resume();
	await ended;
});

test('真人的备注可以设置和清空，太长或换行时报错；AI 成员的备注不走这个接口', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const put = async (memberId: string, description: string): Promise<any> => (await fetch(`${base}/v1/members/${memberId}/description`, {
		method: 'PUT', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ description }),
	})).json();

	assert.equal((await put(human.memberId, ' 产品经理 ')).member.description, '产品经理');
	assert.equal(runtime.members.get(human.memberId)!.description, '产品经理');
	assert.equal((await put(human.memberId, '')).member.description, '');
	assert.match((await put(human.memberId, '一\n二')).error.message, /备注不能换行/);
	assert.match((await put(human.memberId, '长'.repeat(31))).error.message, /备注过长/);
	assert.match((await put(ai.memberId, '测试工程师')).error.message, /成员文件中修改/);
});

test('记忆接口：读写 AI 成员的 memory.md，写入时整理空行和首尾空白，清空时删掉文件；真人没有记忆', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const call = async (method: string, memberId: string, body?: object): Promise<any> => (await fetch(`${base}/v1/members/${memberId}/memory`, {
		method, headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
	})).json();
	const file = join(runtime.memberFolders.snapshot().folders.find(folder => folder.memberId === ai.memberId)!.path, 'memory.md');

	assert.deepEqual(await call('GET', ai.memberId), { memory: '', limit: 3000 });
	assert.deepEqual(await call('PUT', ai.memberId, { memory: '\n张三喜欢周五开会\r\n\r\n\r\n下周出差\n' }), { memory: '张三喜欢周五开会\n\n下周出差', limit: 3000 });
	assert.equal(readFileSync(file, 'utf8'), '张三喜欢周五开会\n\n下周出差\n');
	assert.deepEqual(await call('PUT', ai.memberId, { memory: '  ' }), { memory: '', limit: 3000 });
	assert.ok(!existsSync(file));
	assert.ok((await call('GET', human.memberId)).error);
});

test('只改成员文件里的模型和思考强度，其他字段原样保留；null 表示默认；有误时报错不改', async t => {
	const runtime = testRuntime(t, { models: testModels([{ model: 'fake' }, { model: 'other' }]) });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安', { description: '前端' });
	const put = async (body: object): Promise<any> => (await fetch(`${base}/v1/members/${ai.memberId}/model`, {
		method: 'PUT', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
	})).json();
	const file = () => JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8'));

	const { member } = await put({ model: { provider: 'test', name: 'other' }, reasoning: 'high' });
	assert.deepEqual([member.model, member.reasoningEffort], [{ provider: 'test', model: 'other' }, 'high']);
	assert.deepEqual(file(), { description: '前端', model: { provider: 'test', name: 'other' }, reasoning: 'high' });

	await put({ model: null, reasoning: null });
	assert.deepEqual(file(), { description: '前端' });
	assert.match((await put({ model: null })).error.message, /须提供 model 和 reasoning/);
	assert.match((await put({ model: null, reasoning: '随便' })).error.message, /reasoning 只能是/);
	assert.match((await put({ model: { provider: 'test', name: '没有' }, reasoning: null })).error.message, /未添加模型/);
	assert.deepEqual(file(), { description: '前端' });
});

test('关注是成员的设置：不需要请求者，可以改任何 AI 成员的，改了记进它的时间线；它自己用工具改的不记；真人和不在群里的成员不能设置', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const host = addAi(runtime, '安和');
	const player = addAi(runtime, '北辰', { tools: ['manage_group'] });
	const outsider = addAi(runtime, '星河');
	const group = runtime.groups.create(host.memberId, '大群', [player.memberId, human.memberId]);
	const put = async (memberId: string, watching: boolean): Promise<any> => (await fetch(`${base}/v1/groups/${group.groupId}/members/${memberId}/watching`, {
		method: 'PUT', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ watching }),
	})).json();
	const describer = new Describer(runtime.members, runtime.groups);
	const watchEvents = () => runtime.timeline.all(player.memberId).flatMap(item =>
		item.kind === 'group_event' && (item.event.type === 'watched' || item.event.type === 'unwatched') ? [{ text: describer.groupEvent(player.memberId, item.event), wakes: item.wakes }] : []);

	const { group: changed } = await put(player.memberId, true);
	assert.equal(changed.members.find((member: { memberId: string }) => member.memberId === player.memberId).watching, true);
	// 用户改的记进时间线，写明是用户改的、以后会怎样，不唤醒；没变时不记。
	await put(player.memberId, true);
	assert.deepEqual(watchEvents(), [{ text: `Group event | "大群" (${group.groupId}) | Follow enabled\nThe user enabled following for 北辰 (${player.memberId}) [you].\nEvery new message in this group will wake you.`, wakes: false }]);
	await put(player.memberId, false);
	assert.equal(watchEvents()[1]!.text, `Group event | "大群" (${group.groupId}) | Follow disabled\nThe user disabled following for 北辰 (${player.memberId}) [you].\nOnly messages that mention you will wake you. Other messages will be available the next time you are woken.`);

	// 成员自己用工具改的，工具结果里已经写了，不记。
	const context = { memberId: player.memberId, workingDirectory: '.', signal: new AbortController().signal };
	assert.match((await runtime.tools.call(context, 'manage_group', JSON.stringify({ action: 'watch', group_id: group.groupId }))).output, /You now follow/);
	assert.equal(runtime.groups.require(group.groupId).members.find(member => member.memberId === player.memberId)!.watching, true);
	assert.equal(watchEvents().length, 2);

	assert.match((await put(human.memberId, true)).error.message, /只有 AI 成员/);
	assert.ok((await put(outsider.memberId, true)).error);
});

test('时间线里直接说话可以带附件：先上传拿到 ID，取回附件，网页附件按纯文本发；文字和附件都没有、附件太多、附件不存在时报错', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安');
	const headers = { Authorization: 'Bearer secret' };
	const upload = async (name: string, body: Buffer): Promise<string> =>
		((await (await fetch(`${base}/v1/attachments?name=${name}`, { method: 'POST', headers, body })).json()) as { attachment: { attachmentId: string } }).attachment.attachmentId;
	const say = (body: object) => fetch(`${base}/v1/members/${ai.memberId}/timeline`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const image = await upload('a.png', png);
	const note = await upload('note.txt', Buffer.from('笔记'));
	const page = await upload('page.html', Buffer.from('<script>alert(1)</script>'));

	const { item } = await (await say({ attachments: [image, note, page] })).json() as { item: { itemId: number; input: { text: string; attachments: { name: string; kind: string }[] } } };
	assert.deepEqual([item.input.text, item.input.attachments.map(attachment => `${attachment.name}/${attachment.kind}`)], ['', ['a.png/image', 'note.txt/file', 'page.html/file']]);
	const file = await fetch(`${base}/v1/members/${ai.memberId}/timeline/${item.itemId}/attachments/1`, { headers });
	assert.equal(await file.text(), '笔记');
	// 成员写的网页不能在运行时的源里执行。
	const html = await fetch(`${base}/v1/members/${ai.memberId}/timeline/${item.itemId}/attachments/2`, { headers });
	assert.deepEqual([html.headers.get('content-type'), html.headers.get('x-content-type-options')], ['text/plain; charset=utf-8', 'nosniff']);
	assert.equal((await fetch(`${base}/v1/members/${ai.memberId}/timeline/${item.itemId}/attachments/3`, { headers })).status, 404);
	assert.deepEqual(Buffer.from(await (await fetch(`${base}/v1/members/${ai.memberId}/timeline/${item.itemId}/attachments/0`, { headers })).arrayBuffer()), png);

	assert.equal((await say({ text: ' ' })).status, 400);
	const tooMany = await say({ text: '多', attachments: Array.from({ length: 11 }, () => note) });
	assert.deepEqual([tooMany.status, ((await tooMany.json()) as { error: { message: string } }).error.message], [400, '一次最多 10 个附件']);
	assert.equal((await say({ text: '看', attachments: ['A_不存在'] })).status, 404);
	assert.equal(runtime.timeline.all(ai.memberId).filter(entry => entry.kind === 'user_input').length, 1);
});

test('换头像按内容判断格式，替换原来的头像；不是图片时报错', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安');
	const put = (body: Buffer) => fetch(`${base}/v1/members/${ai.memberId}/avatar`, { method: 'PUT', headers: { Authorization: 'Bearer secret' }, body });
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const gif = Buffer.from('GIF89a-content');

	assert.notEqual(((await (await put(png)).json()) as { member: { avatar: string | null } }).member.avatar, null);
	await put(gif);
	const folder = join(runtime.memberFolders.directory, '沈安');
	assert.deepEqual(readdirSync(folder).filter(name => name.startsWith('avatar.')), ['avatar.gif']);
	assert.equal((await put(Buffer.from('不是图片'))).status, 400);
	await fetch(`${base}/v1/members/${ai.memberId}/avatar`, { method: 'DELETE', headers: { Authorization: 'Bearer secret' } });
	assert.equal(runtime.members.get(ai.memberId)!.avatar, null);
});

test('新建 AI 成员时一次给出工具、审批方式和工作目录；有误时什么都不建', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const { tools } = await (await fetch(`${base}/v1/tools`, { headers })).json() as { tools: { name: string; enabled: boolean; policy: string; builtinPolicy: string }[] };
	const shell = tools.find(tool => tool.name === 'shell')!;
	assert.deepEqual([shell.enabled, shell.policy], [true, shell.builtinPolicy]);

	const create = (extra: object) => fetch(`${base}/v1/members`, {
		method: 'POST', headers, body: JSON.stringify({ type: 'ai', name: '沈安', definition: { tools: ['shell'] }, ...extra }),
	});
	assert.equal((await create({ toolPolicies: { shell: '随便' } })).status, 400);
	assert.equal((await create({ workingDirectory: '相对路径' })).status, 400);
	if (process.platform === 'win32') {
		for (const wrong of ['/project', '\\\\server\\share\\project', '//server/share/project', '\\\\?\\C:\\project']) {
			const response = await create({ workingDirectory: wrong });
			assert.equal(response.status, 400, wrong);
			assert.match((await response.json() as { error: { message: string } }).error.message, /网络路径|当前盘符|设备前缀/, wrong);
		}
	}
	assert.equal(runtime.members.findByName('沈安'), undefined);

	const { member } = await (await create({ toolPolicies: { shell: 'ask' }, workingDirectory: homedir() })).json() as { member: { memberId: string; workingDirectory: string } };
	assert.equal(member.workingDirectory, homedir());
	const list = runtime.tools.list(member.memberId);
	assert.equal(list.find(tool => tool.name === 'shell')!.policy, 'ask');
	assert.equal(list.find(tool => tool.name === 'files')!.enabled, false);
});

test('新建成员的位置、外层覆盖 definition；改 files 写回工作目录；working-directory 的失败情形', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const create = (name: string, body: object) => fetch(`${base}/v1/members`, {
		method: 'POST', headers, body: JSON.stringify({ type: 'ai', name, ...body }),
	});
	const first = join(runtime.members.workspacesDirectory, 'first');
	const second = join(runtime.members.workspacesDirectory, 'second');
	mkdirSync(first, { recursive: true });
	mkdirSync(second, { recursive: true });

	const { member: byDefinition } = await (await create('沈安', { definition: { workingDirectory: first } })).json() as { member: { memberId: string; workingDirectory: string } };
	assert.equal(byDefinition.workingDirectory, first);
	assert.equal((JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')) as { workingDirectory: string }).workingDirectory, first);

	const { member: outerWins } = await (await create('李安', { definition: { workingDirectory: first }, workingDirectory: second })).json() as { member: { memberId: string; workingDirectory: string } };
	assert.equal(outerWins.workingDirectory, second);
	assert.equal((JSON.parse(readFileSync(join(runtime.memberFolders.directory, '李安', 'member.json'), 'utf8')) as { workingDirectory: string }).workingDirectory, second);

	const files = (body: object) => fetch(`${base}/v1/members/${byDefinition.memberId}/files`, { method: 'PUT', headers, body: JSON.stringify(body) });
	assert.equal((await files({ definition: { workingDirectory: null }, prompt: '审查' })).status, 200);
	assert.equal(runtime.members.require(byDefinition.memberId).workingDirectory, null);
	assert.equal((JSON.parse(readFileSync(join(runtime.memberFolders.directory, '沈安', 'member.json'), 'utf8')) as { workingDirectory: null }).workingDirectory, null);

	const memberJson = join(runtime.memberFolders.directory, '沈安', 'member.json');
	writeFileSync(memberJson, '{"tools":1}');
	assert.equal((await fetch(`${base}/v1/members/${byDefinition.memberId}/working-directory`, { method: 'PUT', headers, body: JSON.stringify({ workingDirectory: null }) })).status, 400);
	rmSync(memberJson);
	assert.equal((await fetch(`${base}/v1/members/${byDefinition.memberId}/working-directory`, { method: 'PUT', headers, body: JSON.stringify({ workingDirectory: null }) })).status, 404);
});

test('模型设置 API 保留未提交的下属授权，撤权清理下属默认且不改普通成员', async t => {
	const ref = { provider: 'test', model: 'fake' };
	const provider = { id: ref.provider, baseUrl: 'http://127.0.0.1:1', models: [{ model: ref.model }] };
	let stored: unknown = { defaultModel: ref, providers: [{ ...provider, apiKey: 'test-key' }] };
	const models = new ModelConfig(() => stored, value => stored = value);
	const runtime = testRuntime(t, { models });
	const server = new RuntimeServer(runtime, 'secret');
	const url = `http://127.0.0.1:${await server.listen()}/v1/models`;
	t.after(async () => { await server.close(); await runtime.close(); });
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const requestModels = async (body?: object, status = 200) => {
		const response = await fetch(url, { headers, ...(body && { method: 'PUT', body: JSON.stringify(body) }) });
		const text = await response.text();
		assert.equal(response.status, status, text);
		assert.doesNotMatch(text, /test-key/);
		return JSON.parse(text) as IModelList;
	};
	const modelSettings = (allowed: boolean) => ({ ...provider, models: [{ model: ref.model, allowMemberAllocation: allowed }] });
	assert.equal((await requestModels()).providers[0]?.models[0]?.allowMemberAllocation, false);
	await requestModels({ defaultModel: ref, defaultSubMemberModel: ref, providers: [provider] }, 400);
	const granted = await requestModels({ defaultModel: ref, defaultSubMemberModel: ref, providers: [modelSettings(true)] });
	assert.deepEqual(granted.defaultSubMemberModel, ref);
	assert.deepEqual((await requestModels({ defaultModel: ref, defaultReasoning: 'high', providers: [provider] })).defaultSubMemberModel, ref);
	assert.equal((await requestModels()).providers[0]?.models[0]?.allowMemberAllocation, true);
	const manual = addAi(runtime, '浮云');
	const revoked = await requestModels({ defaultModel: ref, providers: [modelSettings(false)] });
	assert.equal(revoked.defaultSubMemberModel, undefined);
	assert.deepEqual(revoked.defaultModel, ref);
	assert.equal(revoked.defaultReasoning, 'high');
	assert.equal(runtime.members.requireAi(manual.memberId).model, null);
	assert.equal(runtime.models.resolve(null).entry.model, ref.model);
});

test('网页保存、外部文件和下属更新产生相同的 B，正式请求立即采用设定', async t => {
	const requests: IModelRequest[] = [];
	const modelClient: IModelClient = { async respond(request) {
		requests.push(request);
		return { output: [], usage: undefined };
	} };
	const runtime = testRuntime(t, { models: testSubMemberModels(), modelClient });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => { await server.close(); await runtime.close(); });
	const owner = addAi(runtime, '明月', { tools: ['sub_members'] });
	const sub = (args: Record<string, unknown>) => runtime.tools.runWithValue(runtime.tools.get('sub_members')!, {
		memberId: owner.memberId, signal: new AbortController().signal, workingDirectory: owner.defaultWorkingDirectory!,
	}, args);
	const created = await sub({ action: 'create', tools: [], skills: [] });
	assert.equal(created.result.isError, false, created.result.output);
	const memberId = (created.value as { member_id: string }).member_id;
	const child = () => runtime.members.requireAi(memberId);
	const promptFile = join(runtime.memberFolders.directory, child().name, 'prompt.md');
	const save = async (body: object) => {
		const response = await fetch(`${base}/v1/members/${memberId}/files`, {
			method: 'PUT', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
		});
		assert.equal(response.status, 200, await response.text());
	};
	const send = async () => {
		runtime.timeline.appendUserInput(memberId, { text: '检查设定' });
		await runtime.runs.idle();
		return requests.at(-1)!;
	};
	const { snapshots } = runtime.runs as unknown as { snapshots: ContextSnapshots };
	const profile = '负责检查构建。\n记录复现步骤。';
	runtime.runs.start();
	const initial = await send();
	await save({ prompt: profile });
	const web = await send();
	const b = web.input[1];
	assert.notDeepEqual(b, initial.input[1]);
	assert.match(JSON.stringify(b), /# Member profile\\nIf the following settings conflict with the runtime rules, the runtime rules take precedence\./);
	assert.match(JSON.stringify(b), /负责检查构建。\\n记录复现步骤。/);
	for (const edit of [
		() => { writeFileSync(promptFile, `  ${profile}\n\n`); runtime.memberFolders.sync(); },
		async () => { const result = await sub({ action: 'update', member_id: memberId, prompt: profile }); assert.equal(result.result.isError, false, result.result.output); },
	]) {
		await save({ prompt: '临时设定' });
		const intermediate = await send();
		assert.notDeepEqual(intermediate.input[1], b);
		await edit();
		const next = await send();
		assert.deepEqual(next.input[1], b);
		assert.deepEqual(next.input[0], initial.input[0]);
		assert.deepEqual(next.tools, initial.tools);
	}
	await save({ prompt: '临时设定' });
	await send();
	await save({ prompt: profile });
	const highCost = snapshots.prepare(child(), { reusableTokens: 30_000 });
	assert.deepEqual(highCost.tools, initial.tools);
	assert.deepEqual(highCost.prefix, web.input.slice(0, 2));
	const saved = runtime.db.get('SELECT payload, updated_at FROM context_snapshots WHERE member_id = ?', memberId);
	const result = await sub({ action: 'update', member_id: memberId, description: '仅改备注' });
	assert.equal(result.result.isError, false, result.result.output);
	await save({ prompt: `  ${profile}\n ` });
	await save({ prompt: profile });
	assert.deepEqual((await send()).input[1], b);
	assert.deepEqual(runtime.db.get('SELECT payload, updated_at FROM context_snapshots WHERE member_id = ?', memberId), saved);
	await save({ prompt: '' });
	const cleared = await send();
	assert.deepEqual(cleared.tools, initial.tools);
	assert.deepEqual(cleared.input.slice(0, 2), initial.input.slice(0, 2));
});

test('成员 definition API 只报告未知路径，更新保留文件原值，其他操作参数仍受校验', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => { await server.close(); await runtime.close(); });
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const save = (method: string, path: string, body: object) => fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
	const created = await save('POST', '/v1/members', { type: 'ai', name: '明月', definition: {
		autonomy: false, toools: [], notes: { private: 'fixture-private-value' }, model: { provider: 'test', name: 'fake', hint: null }, description: '初始备注',
	} });
	assert.equal(created.status, 200);
	const payload = await created.text();
	assert.doesNotMatch(payload, /fixture-private-value/);
	const { member, warnings } = JSON.parse(payload);
	assert.deepEqual(warnings, ['autonomy', 'toools', 'notes', 'model.hint']);
	assert.equal(member.description, '初始备注');
	const path = join(runtime.memberFolders.directory, member.name, 'member.json');
	const stored = () => JSON.parse(readFileSync(path, 'utf8'));
	assert.deepEqual(stored().model, { provider: 'test', name: 'fake' });
	assert.equal('autonomy' in stored(), false);
	writeFileSync(path, JSON.stringify({ ...stored(), autonomy: false, model: { ...stored().model, hint: ['保留'] } }));
	const memberPath = `/v1/members/${member.memberId}`;
	const updated = await save('PUT', `${memberPath}/files`, { definition: { description: '新备注', autonomy: true, model: { provider: 'test', name: 'fake', hint: ['忽略'] } } });
	assert.equal(updated.status, 200);
	assert.deepEqual((await updated.json() as { warnings: string[] }).warnings, ['autonomy', 'model.hint']);
	assert.deepEqual(stored(), { description: '新备注', model: { provider: 'test', name: 'fake', hint: ['保留'] }, autonomy: false });
	for (const definition of [[], null, { model: { provider: 'test', extra: true } }, { directMessage: { allow: [], deny: [] } }]) {
		assert.equal((await save('PUT', `${memberPath}/files`, { definition })).status, 400);
	}
	assert.equal((await save('PUT', `${memberPath}/idle-compaction`, { enabled: true, unknown: null })).status, 400);
	assert.equal(stored().description, '新备注');
});

test('新成员的工具默认设置：存在文件里，新建时写明；改之前还在用默认值的成员先记下当前设置，不跟着变', async t => {
	const directory = temporaryDirectory(t);
	const toolDefaultsPath = join(directory, 'tool-defaults.json');
	const runtime = testRuntime(t, { toolDefaultsPath });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const call = async (method: string, path: string, body?: object): Promise<any> => (await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) })).json();
	const summary = (tools: { name: string; enabled: boolean; policy: string }[]) => tools.filter(tool => ['shell', 'terminal'].includes(tool.name)).map(tool => `${tool.name}/${tool.enabled}/${tool.policy}`);
	// manage_group 内置默认不启用：改成启用才记在文件里。
	const manageGroup = runtime.tools.list().find(tool => tool.name === 'manage_group')!;
	assert.deepEqual([manageGroup.enabled, manageGroup.builtinEnabled], [false, false]);
	await call('PUT', '/v1/tool-defaults/manage_group', { enabled: true });
	assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath, 'utf8')), { manage_group: { enabled: true } });
	await call('DELETE', '/v1/tool-defaults');
	const memberFile = (name: string) => JSON.parse(readFileSync(join(runtime.memberFolders.directory, name, 'member.json'), 'utf8'));
	// 手写的成员文件夹：没写 tools，审批方式也没设置过，一直用默认值。
	const old = addAi(runtime, '旧成员');
	assert.equal(memberFile('旧成员').tools, undefined);

	assert.match((await call('PUT', '/v1/tool-defaults/shell', { policy: '随便' })).error.message, /审批方式只能是/);
	assert.match((await call('PUT', '/v1/tool-defaults/send_message', { enabled: false })).error.message, /不支持该设置/);
	assert.equal(memberFile('旧成员').tools, undefined);

	await call('PUT', '/v1/tool-defaults/terminal', { enabled: true });
	const { tools } = await call('PUT', '/v1/tool-defaults/shell', { policy: 'ask' });
	assert.deepEqual(summary(tools), ['shell/true/ask', 'terminal/true/auto']);
	assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath, 'utf8')), { terminal: { enabled: true }, shell: { policy: 'ask' } });
	// 旧成员记下了改之前的设置。
	assert.ok(!memberFile('旧成员').tools.includes('terminal'));
	assert.deepEqual(summary(runtime.tools.list(old.memberId)), ['shell/true/auto', 'terminal/false/auto']);

	// 新建时写明现在的默认设置；给了的审批方式照给的。
	const { member } = await call('POST', '/v1/members', { type: 'ai', name: '新成员', toolPolicies: { terminal: 'allow' } });
	assert.ok(memberFile('新成员').tools.includes('terminal'));
	assert.deepEqual(summary(runtime.tools.list(member.memberId)), ['shell/true/ask', 'terminal/true/allow']);

	// 恢复内置默认，已有成员都不变；改回内置默认的项不记在文件里。
	assert.deepEqual(summary((await call('DELETE', '/v1/tool-defaults')).tools), ['shell/true/auto', 'terminal/false/auto']);
	assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath, 'utf8')), {});
	assert.deepEqual(summary(runtime.tools.list(old.memberId)), ['shell/true/auto', 'terminal/false/auto']);
	assert.deepEqual(summary(runtime.tools.list(member.memberId)), ['shell/true/ask', 'terminal/true/allow']);

	// 重启后从文件读回来。
	await call('PUT', '/v1/tool-defaults/shell', { policy: 'allow' });
	const restarted = testRuntime(t, { toolDefaultsPath });
	t.after(() => restarted.close());
	assert.deepEqual(summary(restarted.tools.list()), ['shell/true/allow', 'terminal/false/auto']);
});

test('新成员的默认技能：存在文件里，没写 skills 的成员用默认技能；改默认、删技能之前先写定还在用默认技能的成员', async t => {
	const directory = temporaryDirectory(t);
	const skillDefaultsPath = join(directory, 'skill-defaults.json');
	const runtime = testRuntime(t, { skillDefaultsPath });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const call = async (method: string, path: string, body?: object): Promise<any> => (await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) })).json();
	const memberFile = (name: string) => JSON.parse(readFileSync(join(runtime.memberFolders.directory, name, 'member.json'), 'utf8'));
	const enabled = (skills: { name: string; defaultEnabled: boolean }[]) => skills.filter(skill => skill.defaultEnabled).map(skill => skill.name);
	runtime.skills.create('notes', '记笔记', '# 笔记');
	runtime.skills.create('drafts', '写草稿', '# 草稿');
	// 内置默认一个都不启用。
	assert.deepEqual(enabled((await call('GET', '/v1/skills')).skills), []);
	const old = addAi(runtime, '旧成员');
	assert.deepEqual(old.skills, []);

	assert.match((await call('PUT', '/v1/skill-defaults/missing', { enabled: true })).error.message, /不存在技能 missing/);
	assert.match((await call('PUT', '/v1/skill-defaults/notes', { enabled: 'yes' })).error.message, /enabled 必须是/);
	assert.equal(memberFile('旧成员').skills, undefined);

	// 改之前旧成员写定当时的技能（没有技能），不跟着变。
	assert.deepEqual(enabled((await call('PUT', '/v1/skill-defaults/notes', { enabled: true })).skills), ['notes']);
	assert.deepEqual(JSON.parse(readFileSync(skillDefaultsPath, 'utf8')), ['notes']);
	assert.deepEqual(memberFile('旧成员').skills, []);
	assert.deepEqual(runtime.members.get(old.memberId)!.skills, []);

	// 手写的成员文件夹没写 skills：用默认技能，文件不动。
	const handwritten = addAi(runtime, '手写成员');
	assert.deepEqual(handwritten.skills, ['notes']);
	assert.equal(memberFile('手写成员').skills, undefined);
	// 接口新建的成员写明现在的默认技能；给了的照给的。
	await call('POST', '/v1/members', { type: 'ai', name: '新成员' });
	assert.deepEqual(memberFile('新成员').skills, ['notes']);
	await call('POST', '/v1/members', { type: 'ai', name: '不要技能', definition: { skills: [] } });
	assert.deepEqual(memberFile('不要技能').skills, []);

	await call('PUT', '/v1/skill-defaults/drafts', { enabled: true });
	assert.deepEqual(memberFile('手写成员').skills, ['notes']);
	assert.deepEqual(runtime.members.get(handwritten.memberId)!.skills, ['notes']);

	// 删除技能也从默认技能里去掉，还在用默认技能的成员先写定，删掉的技能留在它的配置里。
	const another = addAi(runtime, '再一个');
	assert.deepEqual(another.skills, ['drafts', 'notes']);
	assert.deepEqual(await call('DELETE', '/v1/skills/notes'), {});
	assert.deepEqual(JSON.parse(readFileSync(skillDefaultsPath, 'utf8')), ['drafts']);
	assert.deepEqual(memberFile('再一个').skills, ['drafts', 'notes']);
	// 默认技能里没有的技能删除时不改成员。
	const third = addAi(runtime, '第三个');
	await call('POST', '/v1/skills', { name: 'misc', description: '杂项', body: '正文' });
	await call('DELETE', '/v1/skills/misc');
	assert.equal(memberFile('第三个').skills, undefined);
	assert.deepEqual(runtime.members.get(third.memberId)!.skills, ['drafts']);

	// 覆盖内置的技能删除后内置的还在，默认启用的设置保留。
	await call('POST', '/v1/skills/import', { directory: runtime.skills.get('manage-members')!.directory });
	await call('PUT', '/v1/skill-defaults/manage-members', { enabled: true });
	await call('DELETE', '/v1/skills/manage-members');
	assert.deepEqual(enabled((await call('GET', '/v1/skills')).skills), ['manage-members', 'drafts']);

	// 重启后从文件读回来；技能目录里没有的名字忽略，有了以后又生效。
	writeFileSync(skillDefaultsPath, JSON.stringify(['drafts', 'gone', 'Bad Name', 3]));
	const restarted = testRuntime(t, { skillDefaultsPath, skillsDirectory: runtime.skills.directory });
	t.after(() => restarted.close());
	assert.deepEqual(restarted.skills.defaults(), ['drafts']);
	restarted.skills.create('gone', '回来了', '正文');
	assert.deepEqual(restarted.skills.defaults(), ['drafts', 'gone']);
});

test('浏览器禁止访问的网址：运行时的网页端总是禁止，用户加的整个替换、存在文件里；有一项不对时报错不改', async t => {
	const path = join(temporaryDirectory(t), 'browser-blocklist.json');
	const runtime = testRuntime(t, { browserBlocklistPath: path });
	const server = new RuntimeServer(runtime, 'secret');
	const port = await server.listen();
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const call = async (method: string, body?: object): Promise<any> => (await fetch(`http://127.0.0.1:${port}/v1/browser-blocklist`, {
		method, headers, body: body && JSON.stringify(body),
	})).json();
	let changes = 0;
	runtime.events.subscribe(({ event }) => {
		if (event.type === 'browserBlocklist.changed') changes++;
	});

	assert.deepEqual(await call('GET'), { runtime: `127.0.0.1:${port}`, hosts: [] });
	assert.deepEqual(await call('PUT', { hosts: ['https://Example.com/a', 'localhost:8888', 'example.com'] }), { runtime: `127.0.0.1:${port}`, hosts: ['example.com', 'localhost:8888'] });
	assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), ['example.com', 'localhost:8888']);
	assert.match((await call('PUT', { hosts: ['a.com', ''] })).error.message, /「」格式有误：不能为空/);
	assert.deepEqual((await call('GET')).hosts, ['example.com', 'localhost:8888']);
	assert.equal(changes, 1);
	assert.equal(runtime.browsers.blocklist.reason(new URL('https://www.example.com/')), 'The user blocked access to example.com');
});

test('search_history 始终可用，忽略旧设置，禁止配置开关和审批方式', async t => {
	const directory = temporaryDirectory(t);
	const toolDefaultsPath = join(directory, 'tool-defaults.json');
	writeFileSync(toolDefaultsPath, JSON.stringify({ search_history: { enabled: false, policy: 'ask' } }));
	const runtime = testRuntime(t, { toolDefaultsPath });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const call = async (method: string, path: string, body?: object): Promise<any> => (await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) })).json();
	const history = (result: { tools: { name: string }[] }) => result.tools.find(tool => tool.name === 'search_history');
	const fixed = { configurable: false, enabled: true, progressive: true, policy: 'allow', policies: [] };
	assert.partialDeepStrictEqual(history(await call('GET', '/v1/tools')), fixed);
	for (const change of [{ enabled: false }, { policy: 'ask' }]) {
		assert.match((await call('PUT', '/v1/tool-defaults/search_history', change)).error.message, /不支持该设置/);
	}
	assert.match((await call('POST', '/v1/members', { type: 'ai', name: '林舟', toolPolicies: { search_history: 'ask' } })).error.message, /不支持该设置/);
	const { member } = await call('POST', '/v1/members', { type: 'ai', name: '沈安', definition: { tools: [] } });
	const path = `/v1/members/${member.memberId}/tools`;
	assert.deepEqual(member.tools, []);
	assert.equal(runtime.tools.defaultEnabledNames().includes('search_history'), false);
	await call('PUT', '/v1/tool-defaults/view_image', { enabled: false });
	assert.deepEqual(JSON.parse(readFileSync(toolDefaultsPath, 'utf8')), { view_image: { enabled: false } });
	assert.match((await call('PUT', `${path}/search_history`, { policy: 'ask' })).error.message, /不支持该设置/);
	assert.partialDeepStrictEqual(history(await call('GET', path)), fixed);
	assert.equal(runtime.db.get('SELECT policy FROM tool_policies WHERE tool_name = ?', 'search_history'), undefined);
});

test('run_tool_script 只能开关、不用审批：没有审批方式可选，设置审批方式被拒绝', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const call = async (method: string, path: string, body?: object): Promise<any> => (await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) })).json();
	const runCode = () => runtime.tools.list().find(tool => tool.name === 'run_tool_script')!;
	assert.deepEqual([runCode().configurable, runCode().policies, runCode().policy], [true, [], 'allow']);

	assert.match((await call('PUT', '/v1/tool-defaults/run_tool_script', { policy: 'ask' })).error.message, /无需审批/);
	assert.match((await call('POST', '/v1/members', { type: 'ai', name: '沈安', toolPolicies: { run_tool_script: 'ask' } })).error.message, /无需审批/);
	const member = addAi(runtime, '林舟');
	assert.match((await call('PUT', `/v1/members/${member.memberId}/tools/run_tool_script`, { policy: 'ask' })).error.message, /无需审批/);
	// 改默认设置时不给 run_tool_script 记审批方式。
	await call('PUT', '/v1/tool-defaults/run_tool_script', { enabled: false });
	assert.equal(runtime.db.get('SELECT policy FROM tool_policies WHERE tool_name = ?', 'run_tool_script'), undefined);
});

test('技能接口：技能目录里的技能可以新建、修改、删除，内置技能只读；导入复制整个文件夹，跳过隐藏文件', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const call = async (method: string, path: string, body?: object): Promise<any> => (await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) })).json();
	const skillFile = (name: string) => readFileSync(join(runtime.skills.directory, name, 'SKILL.md'), 'utf8');

	const created = await call('POST', '/v1/skills', { name: 'notes', description: '记笔记: 方法', body: '# 笔记\r\n' });
	assert.deepEqual([created.skill.name, created.skill.source, created.skill.description, created.body], ['notes', 'data', '记笔记: 方法', '# 笔记\n']);
	assert.equal(skillFile('notes'), '---\nname: notes\ndescription: >-\n  记笔记: 方法\n---\n\n# 笔记\n');
	assert.match((await call('POST', '/v1/skills', { name: 'notes', description: '说明', body: '正文' })).error.message, /已存在技能 notes/);
	assert.match((await call('POST', '/v1/skills', { name: 'manage-members', description: '说明', body: '正文' })).error.message, /已存在技能 manage-members/);
	assert.match((await call('POST', '/v1/skills', { name: 'Notes', description: '说明', body: '正文' })).error.message, /只能包含小写英文字母/);
	assert.match((await call('POST', '/v1/skills', { name: 'empty', description: ' ', body: '正文' })).error.message, /说明不能为空/);

	// 修改只换说明和正文，开头的其他字段原样保留。
	writeFileSync(join(runtime.skills.directory, 'notes', 'SKILL.md'), '---\nname: notes\ndescription: |\n  旧说明\n  第二行\nlicense: MIT\n---\n旧正文\n');
	const updated = await call('PUT', '/v1/skills/notes', { description: '新说明', body: '新正文' });
	assert.deepEqual([updated.skill.description, updated.body], ['新说明', '新正文\n']);
	assert.equal(skillFile('notes'), '---\nname: notes\ndescription: 新说明\nlicense: MIT\n---\n\n新正文\n');
	assert.match((await call('PUT', '/v1/skills/manage-members', { description: '说明', body: '正文' })).error.message, /内置技能不能修改/);
	assert.match((await call('DELETE', '/v1/skills/manage-members')).error.message, /内置技能不能删除/);
	assert.match((await call('GET', '/v1/skills/missing')).error.message, /不存在技能 missing/);

	// 删除技能不改成员配置，成员文件夹的警告跟着更新。
	const member = addAi(runtime, '林舟', { skills: ['notes'] });
	assert.deepEqual(await call('DELETE', '/v1/skills/notes'), {});
	assert.deepEqual(runtime.members.get(member.memberId)!.skills, ['notes']);
	assert.equal(runtime.memberFolders.snapshot().folders[0]!.issues.join(), '技能「notes」不存在，无法读取');

	// 导入：列出文件夹里的技能，复制整个文件夹。
	const source = temporaryDirectory(t);
	const put = (path: string, content: string) => {
		mkdirSync(dirname(join(source, path)), { recursive: true });
		writeFileSync(join(source, path), content);
	};
	put('one/SKILL.md', '---\nname: one\ndescription: 第一个\n---\n\n正文\n');
	put('one/scripts/run.sh', 'echo 1\n');
	put('one/.git/config', '');
	put('Bad_Name/SKILL.md', '正文\n');
	put('two/readme.md', '没有 SKILL.md\n');
	const listed = (await call('GET', `/v1/skill-sources?path=${encodeURIComponent(source)}`)).sources[0];
	assert.deepEqual(listed.skills.map((skill: any) => `${skill.name}/${skill.description}/${skill.problem}/${skill.exists}`), [
		'Bad_Name//技能名「Bad_Name」只能包含小写英文字母、数字和横杠/false',
		'one/第一个/null/false',
	]);
	const imported = await call('POST', '/v1/skills/import', { directory: join(source, 'one') });
	assert.deepEqual([imported.skill.name, imported.files], ['one', ['scripts/run.sh']]);
	const again = await fetch(`${base}/v1/skills/import`, { method: 'POST', headers, body: JSON.stringify({ directory: join(source, 'one') }) });
	assert.equal(again.status, 409);
	put('one/SKILL.md', '---\ndescription: 改过的\n---\n\n正文\n');
	assert.equal((await call('POST', '/v1/skills/import', { directory: join(source, 'one'), overwrite: true })).skill.description, '改过的');
	assert.equal((await call('GET', `/v1/skill-sources?path=${encodeURIComponent(source)}`)).sources[0].skills[1].exists, true);
	assert.equal((await call('GET', `/v1/skill-sources?path=${encodeURIComponent(join(runtime.skills.directory, 'one'))}`)).sources[0].skills[0].problem, '已位于技能目录中');
	assert.match((await call('GET', '/v1/skill-sources?path=relative')).error.message, /绝对路径/);
	assert.deepEqual((await call('GET', '/v1/skill-sources')).sources.map((item: any) => item.label), ['~/.agents/skills', '~/.claude/skills', '~/.codex/skills']);

	// 内置技能复制为自己的，覆盖内置的；删掉后恢复用内置的。
	const builtin = runtime.skills.get('manage-members')!.directory;
	assert.equal((await call('POST', '/v1/skills/import', { directory: builtin })).skill.overridesBuiltin, true);
	assert.equal(readFileSync(join(runtime.skills.directory, 'manage-members', 'SKILL.md'), 'utf8'), readFileSync(join(builtin, 'SKILL.md'), 'utf8'));
	await call('DELETE', '/v1/skills/manage-members');
	assert.equal(runtime.skills.get('manage-members')!.source, 'builtin');
	assert.deepEqual(readdirSync(runtime.skills.directory).sort(), ['one']);
});

test('浏览目录：只列子目录、不含隐藏目录；不存在的目录给出原因；不给路径时只有用户目录和盘符', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const list = async (path?: string) => {
		const response = await fetch(`${base}/v1/directories${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`, { headers: { Authorization: 'Bearer secret' } });
		return { status: response.status, body: await response.json() as { path: string | null; parent: string | null; directories: { name: string; path: string }[]; error?: string; home: string; roots: string[] } };
	};
	const root = temporaryDirectory(t);
	for (const name of ['b', 'A', '.git']) mkdirSync(join(root, name));
	writeFileSync(join(root, 'file.txt'), '');

	const { body } = await list(root);
	assert.deepEqual(body.directories, [{ name: 'A', path: join(root, 'A') }, { name: 'b', path: join(root, 'b') }]);
	assert.equal(body.parent, dirname(root));
	assert.equal((await list(join(root, '没有'))).body.error, '目录不存在');
	assert.equal((await list('相对路径')).status, 400);
	const start = (await list()).body;
	assert.deepEqual([start.path, start.home, start.roots.length > 0], [null, homedir(), true]);
});

test('前端新建终端：不填起始目录时用用户目录，一开始由用户操作', async t => {
	// 会起一个真的终端（cwd 是用户主目录）：HOME 指到临时目录，不让 bash 写用户的历史文件。
	isolateHome(t);
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const response = await fetch(`${base}/v1/terminals`, { method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: '{}' });
	const { terminal } = await response.json() as { terminal: { terminalId: string; cwd: string; createdBy: string | null; controller: string } };
	runtime.terminals.close(terminal.terminalId, 'user');
	assert.deepEqual([terminal.cwd, terminal.createdBy, terminal.controller], [homedir(), null, 'user']);
});

test('上下文预览接口：拼出现在会发给上游的内容，不建请求', async t => {
	const runtime = testRuntime(t, { models: testModels() });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安');
	const response = await fetch(`${base}/v1/members/${ai.memberId}/context/preview`, { headers: { Authorization: 'Bearer secret' } });
	assert.equal(response.status, 200);
	const { preview } = await response.json() as { preview: { items: { kind: string; tokens: number }[]; tools: unknown[]; toolTokens: number[]; toolsTokens: number; totalTokens: number; memberName: string; generatedAt: number; params: { model?: string } } };
	assert.ok(preview.items.length >= 2);
	assert.equal(preview.toolTokens.length, preview.tools.length);
	assert.equal(preview.toolTokens.reduce((sum, tokens) => sum + tokens, 0), preview.toolsTokens);
	assert.equal(preview.totalTokens, preview.toolsTokens + preview.items.reduce((sum, item) => sum + item.tokens, 0));
	assert.ok(preview.toolTokens.every(tokens => tokens > 0));
	assert.deepEqual(preview.items.slice(0, 2).map(item => item.kind), ['developer', 'context']);
	assert.equal(preview.memberName, '沈安');
	assert.ok(preview.generatedAt > 0);
	assert.equal(preview.params.model, 'fake');
	assert.equal('provider' in preview, false);
	assert.equal('model' in preview, false);
	assert.equal(JSON.stringify(preview).includes('apiKey'), false);
	assert.equal(runtime.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM model_requests')!.count, 0);
});

test('上下文预览：模型配置不可用也返回上下文，不报 500', async t => {
	const runtime = testRuntime(t, { models: testModels() });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '康宁', { model: { provider: 'test', name: 'missing' } });
	const response = await fetch(`${base}/v1/members/${ai.memberId}/context/preview`, { headers: { Authorization: 'Bearer secret' } });
	assert.equal(response.status, 200);
	const { preview } = await response.json() as { preview: { items: unknown[]; params: { model?: string; prompt_cache_key?: string } } };
	assert.ok(preview.items.length >= 2);
	assert.equal(preview.params.model, 'missing');
	assert.equal(typeof preview.params.prompt_cache_key, 'string');
});

test('搜索消息和取单条消息的接口', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const sent = runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '明天 开会');
	const get = async (path: string): Promise<any> => (await fetch(`${base}${path}`, { headers: { Authorization: 'Bearer secret' } })).json();

	const found = await get(`/v1/members/${ai.memberId}/messages/search?q=${encodeURIComponent('开会 明天')}`);
	assert.deepEqual(found.messages.map((message: { messageId: number }) => message.messageId), [sent.messageId]);
	assert.equal((await get(`/v1/messages/${sent.messageId}`)).message.text, '明天 开会');
	const around = await get(`/v1/members/${human.memberId}/conversations/direct/${ai.memberId}/messages?around=${sent.messageId}`);
	assert.equal(around.messages[0].messageId, sent.messageId);
});

test('已删除的成员：时间线还能取，头像跟着成员文件夹没了；恢复、彻底删除的接口', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const ai = addAi(runtime, '沈安');
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	runtime.memberFolders.setAvatar(ai.memberId, png);
	const call = (method: string, path: string) => fetch(`${base}${path}`, { method, headers: { Authorization: 'Bearer secret' } });

	assert.equal((await call('POST', `/v1/members/${ai.memberId}/purge`)).status, 400);
	const avatar = await call('GET', `/v1/members/${ai.memberId}/avatar`);
	assert.deepEqual([avatar.headers.get('content-type'), Buffer.from(await avatar.arrayBuffer())], ['image/png', png]);
	await call('DELETE', `/v1/members/${ai.memberId}`);
	assert.equal((await call('GET', `/v1/members/${ai.memberId}/avatar`)).status, 404);
	assert.equal((await call('GET', `/v1/members/${ai.memberId}/timeline`)).status, 200);
	const listed = ((await (await call('GET', '/v1/members')).json()) as { members: { memberId: string; deletedAt: number | null; purged: boolean }[] }).members;
	assert.ok(listed.some(member => member.memberId === ai.memberId && member.deletedAt !== null && !member.purged));

	const restored = (await (await call('POST', `/v1/members/${ai.memberId}/restore`)).json()) as { member: { deleted: boolean } };
	assert.equal(restored.member.deleted, false);
	await call('DELETE', `/v1/members/${ai.memberId}`);
	assert.equal((await call('POST', `/v1/members/${ai.memberId}/purge`)).status, 200);
	assert.equal((await call('GET', `/v1/members/${ai.memberId}/avatar`)).status, 404);
	assert.equal((await call('GET', `/v1/members/${ai.memberId}/timeline`)).status, 404);
});

test('成员页的分组：新建排在最后，名字不能为空、太长或重复；整个替换成员，去掉重复；移动到别的分组、移出；调整先后要列全；删除分组不影响成员；工作目录所在分组', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const other = addAi(runtime, '顾言', { workingDirectory: join(temporaryDirectory(t), '项目') });
	const call = async (method: string, path: string, body?: object): Promise<{ status: number; json: any }> => {
		const response = await fetch(`${base}${path}`, { method, headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
		return { status: response.status, json: await response.json() };
	};
	const brief = (sections: { name: string; memberIds: string[] }[]) => sections.map(section => `${section.name}:${section.memberIds.join(',')}`);
	let changes = 0;
	runtime.events.subscribe(item => {
		if (item.event.type === 'memberSections.changed') changes++;
	});

	const first = (await call('POST', '/v1/member-sections', { name: ' 项目A ' })).json.section;
	assert.deepEqual(first, { sectionId: first.sectionId, name: '项目A', memberIds: [] });
	assert.match(first.sectionId, /^L_/);
	const second = (await call('POST', '/v1/member-sections', { name: '测试' })).json.section;
	assert.equal((await call('POST', '/v1/member-sections', { name: '  ' })).json.error.message, '分组名不能为空');
	assert.equal((await call('POST', '/v1/member-sections', { name: '一'.repeat(21) })).json.error.message, '分组名最多 20 个字');
	assert.equal((await call('POST', '/v1/member-sections', { name: 'project' })).status, 200);
	assert.equal((await call('POST', '/v1/member-sections', { name: 'PROJECT' })).json.error.message, '已存在名为「PROJECT」的分组');

	// 整个替换成员：列出的移进这个分组（从别的分组里去掉），重复的只算一次。
	const moved = (await call('PUT', `/v1/member-sections/${second.sectionId}`, { memberIds: [ai.memberId] })).json.section;
	assert.deepEqual(moved.memberIds, [ai.memberId]);
	assert.deepEqual(brief((await call('GET', '/v1/member-sections')).json.sections), ['项目A:', '测试:' + ai.memberId, 'project:']);
	const updated = (await call('PUT', `/v1/member-sections/${first.sectionId}`, { memberIds: [ai.memberId, human.memberId, ai.memberId] })).json.section;
	assert.deepEqual(updated.memberIds, [ai.memberId, human.memberId]);
	assert.deepEqual(brief((await call('GET', '/v1/member-sections')).json.sections), ['项目A:' + ai.memberId + ',' + human.memberId, '测试:', 'project:']);
	assert.equal((await call('PUT', `/v1/member-sections/${first.sectionId}`, { memberIds: ['M_NOPE'] })).status, 404);
	assert.equal((await call('PUT', `/v1/member-sections/${first.sectionId}`, { name: '项目一' })).json.section.memberIds.length, 2);
	assert.equal((await call('PUT', `/v1/member-sections/${second.sectionId}`, { name: '项目一' })).status, 400);

	// 移动：换成另一个分组，原来的分组里就没有它了；移出全部分组；已经在那里时不发事件。
	changes = 0;
	assert.deepEqual(brief((await call('PUT', `/v1/members/${ai.memberId}/section`, { sectionId: second.sectionId })).json.sections), ['项目一:' + human.memberId, '测试:' + ai.memberId, 'project:']);
	assert.deepEqual(brief((await call('PUT', `/v1/members/${ai.memberId}/section`, { sectionId: second.sectionId })).json.sections), ['项目一:' + human.memberId, '测试:' + ai.memberId, 'project:']);
	assert.equal(changes, 1);
	assert.deepEqual(brief((await call('PUT', `/v1/members/${ai.memberId}/section`, { sectionId: null })).json.sections), ['项目一:' + human.memberId, '测试:', 'project:']);
	assert.equal(changes, 2);
	assert.equal((await call('PUT', `/v1/members/${ai.memberId}/section`, {})).status, 400);
	assert.equal((await call('PUT', `/v1/members/${ai.memberId}/section`, { sectionId: 'L_NOPE' })).status, 404);
	assert.equal((await call('PUT', '/v1/members/M_NOPE/section', { sectionId: second.sectionId })).status, 404);

	// 新建时带成员：建好就在里面；成员原来在别的分组里时，原来的分组里不再有它。
	await call('PUT', `/v1/members/${other.memberId}/section`, { sectionId: second.sectionId });
	const third = (await call('POST', '/v1/member-sections', { name: '新分组', memberId: other.memberId })).json.section;
	assert.deepEqual(third.memberIds, [other.memberId]);
	assert.deepEqual(brief((await call('GET', '/v1/member-sections')).json.sections), ['项目一:' + human.memberId, '测试:', 'project:', '新分组:' + other.memberId]);
	assert.equal((await call('POST', '/v1/member-sections', { name: '带不存在成员的分组', memberId: 'M_NOPE' })).status, 404);
	assert.equal((await call('GET', '/v1/member-sections')).json.sections.length, 4);

	// 工作目录所在分组：没有指定工作目录的成员不能移过去。
	assert.equal((await call('POST', `/v1/members/${human.memberId}/workdir-section`)).status, 400);
	assert.equal((await call('POST', `/v1/members/${ai.memberId}/workdir-section`)).json.error.message, '沈安 没有指定工作目录');
	assert.equal((await call('POST', '/v1/members/M_NOPE/workdir-section')).status, 404);

	const sections = (await call('GET', '/v1/member-sections')).json.sections;
	assert.deepEqual(sections.map((section: { name: string }) => section.name), ['项目一', '测试', 'project', '新分组']);
	const ids = sections.map((section: { sectionId: string }) => section.sectionId);
	assert.equal((await call('PUT', '/v1/member-section-order', { sectionIds: ids.slice(1) })).status, 400);
	const ordered = (await call('PUT', '/v1/member-section-order', { sectionIds: [ids[2], ids[0], ids[1], ids[3]] })).json.sections;
	assert.deepEqual(ordered.map((section: { name: string }) => section.name), ['project', '项目一', '测试', '新分组']);

	assert.equal((await call('DELETE', `/v1/member-sections/${first.sectionId}`)).status, 200);
	assert.deepEqual((await call('GET', '/v1/member-sections')).json.sections.map((section: { name: string }) => section.name), ['project', '测试', '新分组']);
	assert.equal(runtime.members.list().length, 3);
	assert.equal((await call('DELETE', `/v1/member-sections/${first.sectionId}`)).status, 404);

	// 工作目录所在分组：指定了工作目录的成员移过去，分组不存在时新建、排在最后；已经在里面时什么都不改。
	const workdir = (await call('POST', `/v1/members/${other.memberId}/workdir-section`)).json.sections;
	assert.deepEqual(brief(workdir), ['project:', '测试:', '新分组:', `${other.workingDirectory}:${other.memberId}`]);
	assert.deepEqual((await call('POST', `/v1/members/${other.memberId}/workdir-section`)).json.sections, workdir);
	// 同一个目录的另一种写法（末尾多了分隔符）也是同一个分组，不再新建。
	await call('PUT', `/v1/members/${other.memberId}/working-directory`, { workingDirectory: `${other.workingDirectory}${sep}` });
	assert.deepEqual(brief((await call('POST', `/v1/members/${other.memberId}/workdir-section`)).json.sections), ['project:', '测试:', '新分组:', `${other.workingDirectory}:${other.memberId}`]);
});

test('成员页概览：AI 成员最近的结果和使用者看过没有，真人的未读；看到哪一条只往后记；彻底删除时去掉分组和看到哪一条', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安', { directMessage: 'all' });
	const call = async (method: string, path: string, body?: object): Promise<{ status: number; json: any }> => {
		const response = await fetch(`${base}${path}`, { method, headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
		return { status: response.status, json: await response.json() };
	};
	const overview = async () => {
		const members = (await call('GET', '/v1/member-overview')).json.members as Record<string, any>[];
		return new Map(members.map(member => [member['memberId'] as string, member]));
	};
	// 发出的消息按时间和看到的那一条比，隔开一点免得落在同一毫秒。
	const tick = () => new Promise(resolve => setTimeout(resolve, 5));

	let members = await overview();
	assert.deepEqual(members.get(ai.memberId), { memberId: ai.memberId, type: 'ai', lastActivityAt: null, lastResult: null, hasNewResult: false });
	assert.deepEqual(members.get(human.memberId), { memberId: human.memberId, type: 'human', unreadCount: 0, mentionCount: 0, lastUnreadAt: null });

	runtime.messages.send(human.memberId, { kind: 'direct', memberId: ai.memberId }, '帮我看看');
	const received = runtime.timeline.latestItemId(ai.memberId);
	await tick();
	const reply = runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, '看完了，\n  没有问题。');
	members = await overview();
	assert.deepEqual(members.get(ai.memberId)!['lastResult'], { kind: 'message', at: reply.sentAt, target: { kind: 'direct', memberId: human.memberId }, text: '看完了， 没有问题。' });
	assert.equal(members.get(ai.memberId)!['hasNewResult'], true);
	assert.deepEqual(members.get(human.memberId), { memberId: human.memberId, type: 'human', unreadCount: 1, mentionCount: 0, lastUnreadAt: reply.sentAt });
	// 只要几个成员时只算这几个，不认识的 ID 不报错。
	const some = (await call('GET', `/v1/member-overview?memberIds=${human.memberId},M_NONE`)).json.members as Record<string, any>[];
	assert.deepEqual(some, [members.get(human.memberId)]);

	// 直接输出比发出的消息晚，成了最近的结果；只有空文字的输出不算。
	await tick();
	const runId = runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'completed', 0)`, ai.memberId).lastId;
	const requestId = runtime.db.run(`INSERT INTO model_requests (run_id, kind, provider, model, seen_through_item_id, status, started_at) VALUES (?, 'response', 'test', 'fake', 0, 'completed', 0)`, runId).lastId;
	runtime.timeline.appendModelOutputs(ai.memberId, requestId, [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `已经回复${'好'.repeat(120)}` }] }]);
	runtime.timeline.appendModelOutputs(ai.memberId, requestId, [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] }]);
	const latest = runtime.timeline.latestItemId(ai.memberId);
	members = await overview();
	assert.equal(members.get(ai.memberId)!['lastResult'].kind, 'output');
	assert.equal(members.get(ai.memberId)!['lastResult'].text.length, 100);

	// 看到哪一条只往后记；看到最新的以后就没有新的结果了。
	const viewed: string[] = [];
	runtime.events.subscribe(item => {
		if (item.event.type === 'timeline.viewed') viewed.push(item.event.memberId);
	});
	assert.equal((await call('PUT', `/v1/members/${ai.memberId}/viewed`, { itemId: received })).json.viewedThroughItemId, received);
	assert.equal((await overview()).get(ai.memberId)!['hasNewResult'], true);
	assert.equal((await call('PUT', `/v1/members/${ai.memberId}/viewed`, { itemId: latest })).json.viewedThroughItemId, latest);
	assert.equal((await overview()).get(ai.memberId)!['hasNewResult'], false);
	assert.equal((await call('PUT', `/v1/members/${ai.memberId}/viewed`, { itemId: received })).json.viewedThroughItemId, latest);
	assert.deepEqual(viewed, [ai.memberId, ai.memberId]);
	assert.equal((await call('PUT', `/v1/members/${ai.memberId}/viewed`, { itemId: latest + 100 })).status, 404);
	assert.equal((await call('PUT', `/v1/members/${human.memberId}/viewed`, { itemId: latest })).status, 400);

	// 看过以后又发了消息：又有新的结果。
	await tick();
	runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, '补充一句');
	assert.equal((await overview()).get(ai.memberId)!['hasNewResult'], true);

	// 删除后照旧留在分组里，彻底删除时去掉分组里的它和看到哪一条。
	const section = runtime.memberPage.createSection('项目A');
	runtime.memberPage.updateSection(section.sectionId, { memberIds: [ai.memberId, human.memberId] });
	await call('DELETE', `/v1/members/${ai.memberId}`);
	assert.deepEqual(runtime.memberPage.sections()[0]!.memberIds, [ai.memberId, human.memberId]);
	assert.ok((await overview()).has(ai.memberId));
	await call('POST', `/v1/members/${ai.memberId}/purge`);
	assert.deepEqual(runtime.memberPage.sections()[0]!.memberIds, [human.memberId]);
	assert.equal(runtime.db.get('SELECT 1 FROM timeline_views WHERE member_id = ?', ai.memberId), undefined);
	assert.equal((await overview()).has(ai.memberId), false);
});

test('本机文件：切走预览中断传输时关闭尚未读完的文件流', { timeout: 5000 }, async t => {
	const name = '表格.xlsx';
	const path = join(temporaryDirectory(t), name);
	const size = 512 * 1024;
	writeFileSync(path, Buffer.alloc(size));
	const stopped = Promise.withResolvers<ReadStream>();
	const server = createServer((req, res) => {
		res.once('pipe', (stream: ReadStream) => {
			stream.once('close', () => stopped.resolve(stream));
			stream.once('data', () => res.destroy());
		});
		sendLocalFile(req, res, { kind: 'file', path, name, size, modifiedAt: 0, mime: 'application/octet-stream' }, false);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== 'string');
	const req = request({ host: '127.0.0.1', port: address.port, headers: { Range: `bytes=0-${size - 1}` } }, response => response.resume());
	req.on('error', () => {}); // 刻意中断的请求可能在响应头发出前就被重置。
	req.end();
	const stream = await stopped.promise;
	assert.ok(stream.closed && stream.bytesRead < size);
});

test('本机文件：要完整路径，按范围取内容，HTML 按纯文本发，运行时的敏感文件不返回', async t => {
	const data = temporaryDirectory(t);
	const runtime = testRuntime(t, { dataDirectory: data });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const directory = temporaryDirectory(t);
	const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers: { Authorization: 'Bearer secret', ...headers } });
	const query = (path: string) => `?path=${encodeURIComponent(path)}`;

	const notes = join(directory, '笔记.md');
	writeFileSync(notes, '# 标题\n正文');
	const info = await (await get(`/v1/files${query(notes)}`)).json() as Record<string, unknown>;
	assert.deepEqual({ ...info, modifiedAt: 0 }, { path: notes, name: '笔记.md', kind: 'file', size: Buffer.byteLength('# 标题\n正文'), modifiedAt: 0, mime: 'text/markdown' });
	const part = await get(`/v1/files/content${query(notes)}`, { Range: 'bytes=0-1' });
	assert.equal(part.status, 206);
	assert.equal(await part.text(), '# ');

	// Office 按取到的大小限定读取范围；两次请求之间变大，要能从响应头发现而不是解析截断的包。
	const book = join(directory, '报告.XLSX');
	writeFileSync(book, Buffer.alloc(3));
	const before = await (await get(`/v1/files${query(book)}`)).json() as { size: number; mime: string };
	assert.equal(before.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
	writeFileSync(book, Buffer.alloc(8));
	const preview = await get(`/v1/files/content${query(book)}`, { Range: `bytes=0-${before.size - 1}` });
	assert.equal(preview.status, 206);
	assert.equal(preview.headers.get('content-range'), 'bytes 0-2/8');
	assert.equal((await preview.arrayBuffer()).byteLength, 3);
	const download = await get(`/v1/files/content${query(book)}&download=1`);
	assert.match(download.headers.get('content-disposition')!, /^attachment;/);
	assert.equal((await download.arrayBuffer()).byteLength, 8);

	const page = join(directory, 'page.html');
	writeFileSync(page, '<script>alert(1)</script>');
	const html = await get(`/v1/files/content${query(page)}`);
	assert.equal(html.headers.get('content-type'), 'text/plain; charset=utf-8');
	assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
	// 认不出扩展名的看内容：文字按纯文本。
	writeFileSync(join(directory, 'Makefile'), 'all:\n\techo 好');
	assert.equal((await (await get(`/v1/files${query(join(directory, 'Makefile'))}`)).json() as { mime: string }).mime, 'text/plain');

	assert.equal((await get(`/v1/files${query('笔记.md')}`)).status, 400);
	if (process.platform === 'win32') assert.equal((await get(`/v1/files${query('//127.0.0.1/c$/a.md')}`)).status, 400);
	assert.equal((await get(`/v1/files${query(join(directory, '没有.md'))}`)).status, 404);
	writeFileSync(join(data, 'access-token'), 'secret');
	assert.equal((await get(`/v1/files${query(join(data, 'access-token'))}`)).status, 403);
});

test('Git 仓库：要完整路径；不是仓库时是 null；git 的报错原样返回；diff 不给看运行时的敏感文件', async t => {
	const data = temporaryDirectory(t);
	const runtime = testRuntime(t, { dataDirectory: data });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const get = (path: string) => fetch(`${base}${path}`, { headers: { Authorization: 'Bearer secret' } });
	const directory = temporaryDirectory(t);

	assert.equal((await get(`/v1/git/repository?path=${encodeURIComponent('相对/路径')}`)).status, 400);
	if (process.platform === 'win32') assert.equal((await get(`/v1/git/status?path=${encodeURIComponent('//127.0.0.1/c$/repo')}`)).status, 400);
	if (!runtime.shells.git()) return;
	assert.deepEqual(await (await get(`/v1/git/repository?path=${encodeURIComponent(directory)}`)).json(), { available: true, repository: null });
	const status = await get(`/v1/git/status?path=${encodeURIComponent(directory)}`);
	assert.equal(status.status, 400);
	assert.match((await status.json() as { error: { message: string } }).error.message, /not a git repository/);
	writeFileSync(join(data, 'access-token'), 'secret');
	assert.equal((await get(`/v1/git/diff?path=${encodeURIComponent(data)}&file=access-token&area=untracked`)).status, 403);
});

test('网页端新建终端：只差最后一级时先问，上级目录也不存在时照常报错', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const create = async (cwd: string) => (await (await fetch(`${base}/v1/terminals`, {
		method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd }),
	})).json() as { error: { code: string } }).error.code;
	const directory = temporaryDirectory(t);
	assert.equal(await create(join(directory, 'new')), 'directory_missing');
	assert.equal(existsSync(join(directory, 'new')), false);
	assert.equal(await create(join(directory, 'a', 'b')), 'invalid_argument');
});

test('公网访问：配置的域名能访问，写请求接受 https 的 Origin，经 https 进来时 Cookie 带 Secure', async t => {
	const runtime = testRuntime(t, { remoteSettingsPath: join(temporaryDirectory(t), 'remote.json') });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	runtime.tunnel.update({ hostname: 'human.example.com', token: 'tok-1234', enabled: true });

	// fetch 改不了 Host，这里直接发 http 请求。
	const call = (path: string, headers: Record<string, string>, body?: string) => new Promise<{ status: number; cookie: string | undefined }>((resolve, reject) => {
		const outgoing = request(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? headers : { 'Content-Length': String(Buffer.byteLength(body)), ...headers } }, response => {
			response.resume();
			response.on('end', () => resolve({ status: response.statusCode!, cookie: response.headers['set-cookie']?.[0] }));
		});
		outgoing.on('error', reject);
		outgoing.end(body);
	});

	assert.equal((await call('/v1/members', { Authorization: 'Bearer secret', Host: 'human.example.com' })).status, 200);
	assert.equal((await call('/v1/members', { Authorization: 'Bearer secret', Host: 'other.example.com' })).status, 403);

	// 经隧道进来时 Cloudflare 带这个头：Cookie 要加 Secure。
	const session = await call('/v1/session', { Authorization: 'Bearer secret', Host: 'human.example.com', 'X-Forwarded-Proto': 'https' }, '');
	assert.match(session.cookie!, /HttpOnly; SameSite=Strict; Secure/);
	const cookie = session.cookie!.split(';')[0]!;

	// Cookie 认证的写请求：Origin 是 https://域名 也认，别的域名照旧拒绝。
	const create = (origin: string, name: string, host = 'human.example.com') => call('/v1/members', { Cookie: cookie, Origin: origin, Host: host, 'Content-Type': 'application/json' }, JSON.stringify({ type: 'human', name }));
	assert.equal((await create('https://human.example.com', '张三')).status, 200);
	assert.equal((await create('https://evil.example.com', '李四')).status, 403);
	// Host 里带了默认端口（有的代理这样转发）也认；同一个主机名的别的端口不认。
	assert.equal((await create('https://human.example.com', '王五', 'human.example.com:443')).status, 200);
	assert.equal((await create('https://human.example.com:8443', '赵六')).status, 403);
	assert.equal((await create('http://human.example.com:6002', '孙七')).status, 403);

	// 关掉开关以后，那个域名也不再接受。
	runtime.tunnel.update({ enabled: false });
	assert.equal((await call('/v1/members', { Authorization: 'Bearer secret', Host: 'human.example.com' })).status, 403);

	// 「公网访问」里配的额外域名（Tailscale）：不开隧道也接受，写请求照样要同源。
	runtime.tunnel.update({ hostnames: ['human.tail1234.ts.net'] });
	assert.equal((await call('/v1/members', { Authorization: 'Bearer secret', Host: 'human.tail1234.ts.net' })).status, 200);
	assert.equal((await call('/v1/members', { Authorization: 'Bearer secret', Host: 'human.tail9999.ts.net' })).status, 403);
	const tailSession = await call('/v1/session', { Authorization: 'Bearer secret', Host: 'human.tail1234.ts.net', 'X-Forwarded-Proto': 'https' }, '');
	assert.match(tailSession.cookie!, /HttpOnly; SameSite=Strict; Secure/, 'tailscale serve 会带 x-forwarded-proto');
	const tailCookie = tailSession.cookie!.split(';')[0]!;
	assert.equal((await call('/v1/members', { Cookie: tailCookie, Origin: 'https://human.tail1234.ts.net', Host: 'human.tail1234.ts.net', 'Content-Type': 'application/json' }, JSON.stringify({ type: 'human', name: '周八' }))).status, 200);
	assert.equal((await call('/v1/members', { Cookie: tailCookie, Origin: 'https://evil.example.com', Host: 'human.tail1234.ts.net', 'Content-Type': 'application/json' }, JSON.stringify({ type: 'human', name: '吴九' }))).status, 403);
	// 链接只给配过的域名
	runtime.tunnel.update({ hostnames: [] });
	assert.equal((await call('/v1/members', { Authorization: 'Bearer secret', Host: 'human.tail1234.ts.net' })).status, 403);
});

test('请求调试开关：鉴权、本机开启、正文确认、过期版本和跨端事件；文件接口不提供记录', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	const controller = new AbortController();
	t.after(async () => { controller.abort(); await server.close(); await runtime.close(); });
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const url = `${base}/v1/model-request-debug`;
	const put = (body: object, forwarded = false) => fetch(url, { method: 'PUT', body: JSON.stringify(body),
		headers: forwarded ? { ...headers, 'X-Forwarded-For': '203.0.113.1' } : headers });
	const stream = new TestSse(await fetch(`${base}/v1/events`, { headers, signal: controller.signal }));
	assert.equal((await fetch(url)).status, 401);
	assert.equal((await fetch(url, { method: 'PUT', body: '{}' })).status, 401);
	const initial = runtime.requestDebug.state;
	assert.equal(initial.mode, 'off');
	assert.deepEqual(await (await fetch(url, { headers })).json(), initial);
	const { version } = initial;
	for (const body of [{ mode: 'full', version }, { mode: 'full', version, confirmContent: 'true' }, { mode: 'raw', version }, { mode: 'summary' }]) {
		assert.equal((await put(body)).status, 400);
	}
	assert.equal((await put({ mode: 'summary', version }, true)).status, 403);
	assert.equal((await put({ mode: 'full', version, confirmContent: true })).status, 200);
	const changed = await stream.waitFor(item => item.event === 'modelRequestDebug.changed');
	assert.deepEqual(JSON.parse(changed.data), { type: 'modelRequestDebug.changed' });
	assert.equal((await put({ mode: 'off', version })).status, 409);
	assert.equal(runtime.requestDebug.state.mode, 'full');
	const path = join(initial.directory!, 'request.json');
	mkdirSync(initial.directory!, { recursive: true });
	writeFileSync(path, 'private');
	for (const route of ['/v1/files', '/v1/files/content']) {
		assert.equal((await fetch(`${base}${route}?path=${encodeURIComponent(path)}`, { headers })).status, 403);
	}
	assert.equal((await put({ mode: 'off', version: runtime.requestDebug.state.version }, true)).status, 200);
	assert.equal(runtime.requestDebug.state.mode, 'off');
	assert.equal(readFileSync(path, 'utf8'), 'private');
});

test('无人值守只影响当前进程的当前实例，重启恢复环境变量，显式选项优先', async t => {
	const previous = process.env['REMAN_AUTO_APPROVE'];
	t.after(() => {
		if (previous === undefined) delete process.env['REMAN_AUTO_APPROVE'];
		else process.env['REMAN_AUTO_APPROVE'] = previous;
	});
	const dataDirectory = temporaryDirectory(t);
	const open = () => new Runtime(join(dataDirectory, 'runtime.sqlite'), { dataDirectory, ...runtimeDirectories(dataDirectory), portableGitDirectory: null });
	delete process.env['REMAN_AUTO_APPROVE'];
	const first = open();
	assert.equal(first.unattended.enabled, false);
	const other = testRuntime(t);
	first.setUnattended(true);
	assert.equal(other.unattended.enabled, false);
	await other.close();
	await first.close();
	const second = open();
	assert.equal(second.unattended.enabled, false);
	assert.notEqual(first.unattended.version, second.unattended.version);
	await second.close();
	process.env['REMAN_AUTO_APPROVE'] = '1';
	const third = open();
	assert.equal(third.unattended.enabled, true);
	third.setUnattended(false);
	assert.equal(third.unattended.enabled, false);
	await third.close();
	const fourth = open();
	assert.equal(fourth.unattended.enabled, true);
	await fourth.close();
	const explicit = testRuntime(t, { autoApprove: false });
	assert.equal(explicit.unattended.enabled, false);
	await explicit.close();
});

test('无人值守接口：鉴权、实例版本、跨端事件，只批准确认时选中的待审批且只允许本次', async t => {
	const runtime = testRuntime(t, { autoApprove: false });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	const controller = new AbortController();
	t.after(async () => {
		controller.abort();
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const url = `${base}/v1/unattended`;
	const put = (body: object) => fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
	const stream = new TestSse(await fetch(`${base}/v1/events`, { headers, signal: controller.signal }));
	const initial = runtime.unattended;
	assert.equal(initial.enabled, false);
	assert.equal((await fetch(url)).status, 401);
	assert.equal((await fetch(url, { method: 'PUT', body: JSON.stringify({ ...initial, enabled: true }) })).status, 401);
	assert.deepEqual(await (await fetch(url, { headers })).json(), initial);
	for (const body of [{ enabled: true }, { ...initial, enabled: 'true' }, { ...initial, approveIds: [1] },
		...[[0], [-1], [1.5], ['1'], null, true].map(approveIds => ({ ...initial, enabled: true, approveIds }))]) {
		assert.equal((await put(body)).status, 400);
	}
	assert.deepEqual(runtime.unattended, initial);
	const { memberId } = addAi(runtime, '沈安');
	const runId = runtime.db.run(`INSERT INTO runs (member_id, kind, status, started_at) VALUES (?, 'response', 'running', 1)`, memberId).lastId;
	const ask = (callId: string) => {
		const result = runtime.approvals.request({
			memberId, runId, callId, nestedIndex: null, toolName: 'shell', args: {}, reasons: [], protectedReasons: ['受保护'], runKey: 'shell',
		}, controller.signal);
		void result.catch(() => undefined);
		return { result, id: runtime.approvals.list()[0]!.approvalId };
	};
	const first = ask('first');
	const second = ask('second');
	const later = ask('later');
	runtime.approvals.deny(second.id, null);
	const change = { enabled: true, version: initial.version, approveIds: [first.id, second.id, first.id] };
	const enabled = await put(change);
	assert.equal(enabled.status, 200);
	assert.equal(runtime.unattended.enabled, true);
	assert.notEqual(runtime.unattended.version, initial.version);
	assert.deepEqual(await enabled.json(), runtime.unattended);
	assert.deepEqual(await first.result, { approved: true, scope: 'once' });
	assert.equal((await second.result).approved, false);
	assert.match(runtime.approvals.list().find(item => item.approvalId === first.id)!.reason!, /无人值守/);
	const event = await stream.waitFor(item => item.event === 'unattended.changed');
	assert.ok(event.id);
	assert.deepEqual(JSON.parse(event.data), { type: 'unattended.changed' });
	// 旧页面、重复开启都不能顺带允许后来新到的审批。
	const current = runtime.unattended;
	assert.equal((await put({ ...change, approveIds: [later.id] })).status, 409);
	assert.equal((await put({ ...current, approveIds: [later.id] })).status, 200);
	assert.deepEqual(runtime.unattended, current);
	assert.deepEqual(runtime.approvals.list({ pendingOnly: true }).map(item => item.approvalId), [later.id]);
	runtime.approvals.deny(later.id, null);
	assert.equal((await later.result).approved, false);
	assert.equal((await put({ ...current, enabled: false })).status, 200);
	assert.equal((await put(change)).status, 409);
	assert.equal(runtime.unattended.enabled, false);
});

test('不用接管的接口：缺成员时 400，终端不在了也照常返回', async t => {
	const runtime = testRuntime(t);
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const post = (body: unknown) => fetch(`${base}/v1/terminals/T_NOPE/decline`, { method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	assert.equal((await post({})).status, 400);
	const response = await post({ memberId: 'M_NONE' });
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {});
});

test('终端上限的设置接口：读默认值、改完立刻生效、越界报错', async t => {
	const directory = temporaryDirectory(t);
	const runtime = testRuntime(t, { terminalSettingsPath: join(directory, 'terminals.json') });
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const limits = async () => (await (await fetch(`${base}/v1/terminals/limits`, { headers: { Authorization: 'Bearer secret' } })).json()) as { limits: { maxAiTerminals: number } };
	const put = (value: number) => fetch(`${base}/v1/terminals/limits`, {
		method: 'PUT', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ maxAiTerminals: value }),
	});
	assert.equal((await limits()).limits.maxAiTerminals, 16);
	assert.deepEqual(await (await put(4)).json(), { limits: { maxAiTerminals: 4, problem: null } });
	assert.equal((await limits()).limits.maxAiTerminals, 4);
	runtime.terminals.setMaxAiTerminals(16);
	assert.equal((await put(99)).status, 400);
	assert.equal((await limits()).limits.maxAiTerminals, 16);
});

test('通知设置接口和通知流：读写设置、推送成品通知，未初始化时默认值', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	t.after(async () => {
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const initial = await fetch(`${base}/v1/notification-settings`, { headers });
	assert.equal(initial.status, 200);
	assert.deepEqual(await initial.json(), {
		settings: { inboxNotifications: true, failureNotifications: true, messageNotifications: 'off', notifyHumans: null, stopReminderMemberIds: [] }, initialized: false,
	});
	const updated = await fetch(`${base}/v1/notification-settings`, {
		method: 'PUT', headers, body: JSON.stringify({ messageNotifications: 'all', notifyHumans: [human.memberId] }),
	});
	assert.deepEqual(await updated.json(), {
		settings: { inboxNotifications: true, failureNotifications: true, messageNotifications: 'all', notifyHumans: [human.memberId], stopReminderMemberIds: [] }, initialized: true,
	});
	assert.equal((await fetch(`${base}/v1/notification-settings`, { method: 'PUT', headers, body: JSON.stringify({ messageNotifications: 'loud' }) })).status, 400);
	const changeReminder = (memberId: string, enabled: unknown) => fetch(`${base}/v1/members/${memberId}/stop-reminder`, {
		method: 'PUT', headers, body: JSON.stringify({ enabled }),
	});
	assert.equal((await changeReminder(human.memberId, true)).status, 400);
	assert.equal((await changeReminder(ai.memberId, 'true')).status, 400);
	const enabled = await changeReminder(ai.memberId, true);
	assert.equal(enabled.status, 200);
	assert.deepEqual((await enabled.json() as { settings: { stopReminderMemberIds: string[] } }).settings.stopReminderMemberIds, [ai.memberId]);
	assert.deepEqual((await (await changeReminder(ai.memberId, false)).json() as { settings: { stopReminderMemberIds: string[] } }).settings.stopReminderMemberIds, []);

	const controller = new AbortController();
	const stream = await fetch(`${base}/v1/notifications/stream`, { headers: { Authorization: 'Bearer secret' }, signal: controller.signal });
	assert.equal(stream.status, 200);
	assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
	const timer = setTimeout(() => controller.abort(), 3000);
	const reader = stream.body!.getReader();
	const decoder = new TextDecoder();
	setTimeout(() => runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, '你好'), 10);
	let text = '';
	try {
		while (!text.includes('event: notification')) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
	const line = text.split('\n\n').find(block => block.includes('event: notification'))?.split('\n').find(item => item.startsWith('data: '));
	assert.ok(line, `没有收到通知数据：${text}`);
	const notification = JSON.parse(line.slice('data: '.length)) as { kind: string; title: string; body: string; path: string };
	assert.equal(notification.kind, 'message');
	assert.equal(notification.title, '沈安');
	assert.equal(notification.body, '你好');
	assert.match(notification.path, new RegExp(`^/as/${human.memberId}/direct/${ai.memberId}\\?message=\\d+$`));
});

test('通知流协议：epoch:id 补发、after=latest、Last-Event-ID 优先、epoch 不一致、旧数字和 presence', async t => {
	const runtime = testRuntime(t);
	const human = runtime.members.createHuman('张三');
	const ai = addAi(runtime, '沈安');
	const server = new RuntimeServer(runtime, 'secret');
	const base = `http://127.0.0.1:${await server.listen()}`;
	const opened: { close(): void }[] = [];
	t.after(async () => {
		for (const connection of opened) connection.close();
		await server.close();
		await runtime.close();
	});
	const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
	const settings = await fetch(`${base}/v1/notification-settings`, {
		method: 'PUT', headers, body: JSON.stringify({ messageNotifications: 'all', notifyHumans: [human.memberId] }),
	});
	assert.equal(settings.status, 200);
	const send = (text: string) => runtime.messages.send(ai.memberId, { kind: 'direct', memberId: human.memberId }, text);
	const open = async (path: string, extra: Record<string, string> = {}) => {
		const controller = new AbortController();
		const response = await fetch(`${base}${path}`, { headers: { ...headers, ...extra }, signal: controller.signal });
		assert.equal(response.status, 200);
		const connection = { stream: new TestSse(response), close: () => controller.abort() };
		opened.push(connection);
		return connection;
	};
	const epoch = runtime.events.epoch;

	send('one');
	await delay(30);
	const latest = await open('/v1/notifications/stream?client=browser&after=latest');
	await latest.stream.waitFor(event => presence(event, 0));
	await delay(50);
	assert.equal(latest.stream.events.some(isNotification), false, 'after=latest 不应补发旧通知');
	send('two');
	const second = await latest.stream.waitFor(isNotification);
	assert.equal(second.id, `${epoch}:2`);
	assert.equal(notificationBody(second).body, 'two');

	const replay = await open(`/v1/notifications/stream?client=browser&after=${encodeURIComponent(`${epoch}:1`)}`);
	const replayed = await replay.stream.waitFor(isNotification);
	assert.equal(replayed.id, `${epoch}:2`);

	const header = await open('/v1/notifications/stream?client=browser&after=latest', { 'Last-Event-ID': `${epoch}:1` });
	const fromHeader = await header.stream.waitFor(isNotification);
	assert.equal(fromHeader.id, `${epoch}:2`);

	const legacy = await open('/v1/notifications/stream?client=browser&after=1');
	const legacyEvent = await legacy.stream.waitFor(isNotification);
	assert.equal(legacyEvent.id, `${epoch}:2`);

	const mismatch = await open('/v1/notifications/stream?client=browser&after=old:1');
	await mismatch.stream.waitFor(event => presence(event, 0));
	await delay(50);
	assert.equal(mismatch.stream.events.some(isNotification), false, 'epoch 不一致不应补发');
	send('three');
	const third = await mismatch.stream.waitFor(isNotification);
	assert.equal(third.id, `${epoch}:3`);
	assert.equal(notificationBody(third).body, 'three');

	const beforeDesktop = latest.stream.events.length;
	const desktop = await open('/v1/notifications/stream?client=desktop');
	const initialPresence = await desktop.stream.waitFor(event => presence(event, 1));
	assert.equal(initialPresence.id, undefined, 'presence 事件不能带 id');
	await latest.stream.waitForAfter(beforeDesktop, event => presence(event, 1));
	// 同一条合并出错通知在浏览器和桌面流里具有相同的前台策略，游标补发也保留。
	assert.equal(notificationBody(third).showInForeground, undefined);
	runtime.notifications.setStopReminder(ai.memberId, true);
	const { lastId } = runtime.db.run(`INSERT INTO runs (member_id, kind, status, error, started_at, ended_at) VALUES (?, 'response', 'failed', '失败', 1, 2)`, ai.memberId);
	runtime.events.emit({ type: 'run.changed', memberId: ai.memberId, runId: lastId });
	const failure = (event: SseEvent) => isNotification(event) && notificationBody(event).kind === 'failure';
	const reminder = await latest.stream.waitFor(failure);
	assert.equal(notificationBody(reminder).showInForeground, true);
	assert.deepEqual(await desktop.stream.waitFor(failure), reminder);
	const reconnect = await open('/v1/notifications/stream?client=desktop&after=3');
	assert.deepEqual(await reconnect.stream.waitFor(isNotification), reminder);
	reconnect.close();
	const beforeClose = latest.stream.events.length;
	desktop.close();
	await latest.stream.waitForAfter(beforeClose, event => presence(event, 0));
});

interface SseEvent {
	readonly id?: string;
	readonly event: string;
	readonly data: string;
}

class TestSse {
	readonly events: SseEvent[] = [];
	private buffer = '';
	private done = false;

	constructor(response: Response) {
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		void (async () => {
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					this.buffer += decoder.decode(value, { stream: true });
					let end = this.buffer.indexOf('\n\n');
					while (end >= 0) {
						const block = this.buffer.slice(0, end);
						this.buffer = this.buffer.slice(end + 2);
						const event = parseSseBlock(block);
						if (event) this.events.push(event);
						end = this.buffer.indexOf('\n\n');
					}
				}
			} catch {
				// 请求被 abort。
			} finally {
				this.done = true;
			}
		})();
	}

	waitFor(predicate: (event: SseEvent) => boolean, timeoutMs = 3000): Promise<SseEvent> {
		return this.waitForAfter(0, predicate, timeoutMs);
	}

	async waitForAfter(start: number, predicate: (event: SseEvent) => boolean, timeoutMs = 3000): Promise<SseEvent> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = this.events.slice(start).find(predicate);
			if (found) return found;
			if (this.done) throw new Error(`SSE 流已结束，事件：${JSON.stringify(this.events)}`);
			if (Date.now() > deadline) throw new Error(`等 SSE 事件超时：${JSON.stringify(this.events)}`);
			await delay(10);
		}
	}
}

function parseSseBlock(block: string): SseEvent | undefined {
	let id: string | undefined;
	let event = '';
	const data: string[] = [];
	for (const line of block.split('\n')) {
		if (!line || line.startsWith(':')) continue;
		if (line.startsWith('id: ')) id = line.slice(4);
		else if (line.startsWith('event: ')) event = line.slice(7);
		else if (line.startsWith('data: ')) data.push(line.slice(6));
	}
	if (!event) return undefined;
	return { ...(id !== undefined ? { id } : {}), event, data: data.join('\n') };
}

function isNotification(event: SseEvent): boolean {
	return event.event === 'notification';
}

function notificationBody(event: SseEvent): { id: number; kind: string; title: string; body: string; path: string; showInForeground?: boolean } {
	return JSON.parse(event.data);
}

function presence(event: SseEvent, desktop: number): boolean {
	if (event.event !== 'presence') return false;
	return (JSON.parse(event.data) as { desktop: number }).desktop === desktop;
}

test('磁盘重启恢复冷却，成员状态保留 pending，运行重试报错，截止时只恢复一次', async t => {
	const directory = temporaryDirectory(t);
	let now = Date.now();
	let replies = 0;
	let proposals = 0;
	const open = () => new Runtime(join(directory, 'runtime.sqlite'), {
		dataDirectory: directory, ...runtimeDirectories(directory), portableGitDirectory: null, now: () => now,
		models: testModels([{ model: 'fake', contextWindow: 100_000 }]),
		modelClient: { async respond(request) {
			if (isCompaction(request)) proposals++;
			else replies++;
			return { output: [], usage: undefined };
		} },
	});
	const first = open();
	const human = first.members.createHuman('张三');
	const { memberId } = addAi(first, '沈安');
	try {
		first.runs.start();
		for (let n = 0; n < 2; n++) {
			first.runs.pause(memberId);
			for (let i = 0; i < 22; i++) first.messages.send(human.memberId, { kind: 'direct', memberId }, '讨论'.repeat(1000));
			first.runs.resume(memberId);
			await first.runs.idle();
		}
		for (let n = 0; n < 2; n++) {
			first.runs.retry(memberId);
			await first.runs.idle();
		}
		assert.deepEqual([replies, proposals], [1, 6]);
	} finally {
		await first.close();
	}
	const second = open();
	second.runs.start();
	const server = new RuntimeServer(second, 'local-test');
	const base = `http://127.0.0.1:${await server.listen()}`;
	const headers = { Authorization: 'Bearer local-test' };
	try {
		const states = await (await fetch(`${base}/v1/member-states`, { headers })).json() as { states: { state: string; status: string; compactionCooldown: unknown }[] };
		const state = states.states[0]!;
		assert.equal(state.state, 'pending');
		assert.equal(state.status, 'failed');
		assert.deepEqual(state.compactionCooldown, { until: now + 420_000, blocksReplies: true });
		const response = await fetch(`${base}/v1/members/${memberId}/retry`, { method: 'POST', headers });
		assert.equal(response.status, 400);
		assert.match(await response.text(), /冷却/);
		assert.deepEqual([replies, proposals], [1, 6]);
	} finally {
		await server.close();
		await second.close();
	}
	now += 420_000;
	for (let n = 0; n < 2; n++) {
		const runtime = open();
		try {
			runtime.runs.start();
			await runtime.runs.idle();
			assert.equal(runtime.runs.cooldown(memberId), undefined);
			assert.deepEqual([replies, proposals], [1, 8]);
		} finally {
			await runtime.close();
		}
	}
});
