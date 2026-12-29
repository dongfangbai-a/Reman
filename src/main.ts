import { RuntimeLog } from './common/runtimeLog.ts';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { errorMessage } from './common/errors.ts';
import { Secrets } from './common/secrets.ts';
import { defaultDataDirectory, RUNTIME_DATABASE_FILE, runtimeDirectories } from './dataDirectory.ts';
import { Database } from './database/database.ts';
import { DataDirectoryLock } from './database/lock.ts';
import { listenOnRuntimePort, writeSavedPort } from './desktopPort.ts';
import { ModelConfig } from './models/config.ts';
import { assertRemanDataDirectory, initRemanDataDirectory, parseRemrtCommand, REMRT_USAGE } from './remrt.ts';
import { Runtime } from './runtime.ts';
import { RuntimeServer } from './server/server.ts';
import { ensureHome } from './shells/home.ts';

/** 前端读这个文件找到运行时：端口、访问令牌。 */
const CONNECTION_FILE = 'runtime.json';
/** 访问令牌存在这里，重启后沿用，网页端的 Cookie 和收藏的链接才不会失效。 */
const TOKEN_FILE = 'access-token';
/** 加密配置里密钥的钥匙，第一次启动时生成。 */
const SECRET_KEY_FILE = 'secret-key';
/** 上次成功监听的端口，自动选端口时优先沿用。 */
const DESKTOP_PORT_FILE = 'desktop-port';
const DEFAULT_PORT = 6001;
/** 网页端的构建结果。 */
const WEB_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist');

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args[0] === '--remrt') {
		const command = parseRemrtCommand(args.slice(1));
		if (command.action === 'help') { console.log(REMRT_USAGE); return; }
		if (command.action === 'init') {
			await initRemanDataDirectory(command.dataDirectory);
			console.log(`已初始化 Reman 数据目录：${command.dataDirectory}`);
			return;
		}
		assertRemanDataDirectory(command.dataDirectory);
		return start(command.dataDirectory, command.port, false, true);
	}
	const { values } = parseArgs({ args, options: { 'data-dir': { type: 'string' }, port: { type: 'string' }, 'shutdown-on-stdin': { type: 'boolean' } } });
	const dataDirectory = values['data-dir'] ? resolve(values['data-dir']) : defaultDataDirectory();
	mkdirSync(dataDirectory, { recursive: true });
	return start(dataDirectory, values.port ? Number(values.port) : DEFAULT_PORT, values['shutdown-on-stdin'] ?? false);
}

async function start(dataDirectory: string, requestedPort: number, shutdownOnStdin: boolean, remrt = false): Promise<void> {
	// 桌面壳、cmd 启动的运行时没有 HOME（Git Bash 才有）：bash 的 ~ 会变成当前目录。
	ensureHome();
	const lock = await DataDirectoryLock.acquire(dataDirectory);
	const databasePath = join(dataDirectory, RUNTIME_DATABASE_FILE);
	if (remrt) {
		try { Database.assertExistingReman(databasePath); } catch (error) { lock.release(); throw error; }
	}
	const log = new RuntimeLog(dataDirectory);
	let runtime: Runtime;
	let token: string;
	try {
		const directories = runtimeDirectories(dataDirectory);
		mkdirSync(directories.eventRoutesDirectory, { recursive: true });
		const secrets = Secrets.fromFile(join(dataDirectory, SECRET_KEY_FILE));
		const models = ModelConfig.fromFile(join(dataDirectory, 'models.json'), secrets);
		models.encryptKeys();
		token = accessToken(join(dataDirectory, TOKEN_FILE));
		runtime = new Runtime(databasePath, {
			dataDirectory, log, existingRemanDatabaseOnly: remrt,
			...directories,
			models,
			secrets,
			toolDefaultsPath: join(dataDirectory, 'tool-defaults.json'),
			skillDefaultsPath: join(dataDirectory, 'skill-defaults.json'),
			browserBlocklistPath: join(dataDirectory, 'browser-blocklist.json'),
			mcpPath: join(dataDirectory, 'mcp.json'),
			customToolsConfigPath: join(dataDirectory, 'custom-tools.json'),
			sandboxSettingsPath: join(dataDirectory, 'sandbox.json'),
			terminalSettingsPath: join(dataDirectory, 'terminals.json'),
			remoteSettingsPath: join(dataDirectory, 'remote.json'),
			notificationSettingsPath: join(dataDirectory, 'notifications.json'),
			cloudflaredDirectory: join(dataDirectory, 'cloudflared'),
			accessToken: token,
		});
	} catch (error) {
		log.write('runtime.start_failed');
		await log.close();
		lock.release();
		console.error(`打开数据目录失败：${errorMessage(error)}`);
		console.error(`数据库文件：${join(dataDirectory, RUNTIME_DATABASE_FILE)}；执行过迁移时备份在 runtime.sqlite.bak`);
		process.exitCode = 1;
		return;
	}
	// 只在桌面客户端首次启动时创建内置成员；评测、脚本和直接 npm start 都不播种。
	if (!remrt && process.env['REMAN_DESKTOP'] === '1') {
		try {
			runtime.seedBuiltinMembers();
		} catch (error) {
			console.error('创建内置成员失败：', error);
		}
	}
	const server = new RuntimeServer(runtime, token, WEB_DIRECTORY);
	const savedPortFile = join(dataDirectory, DESKTOP_PORT_FILE);
	let port: number;
	try {
		port = await listenOnRuntimePort(server, requestedPort, savedPortFile);
	} catch (error) {
		// 端口被占这类：已经启动的 MCP 服务器、事件来源要关掉再退出。
		try { await runtime.close(); } finally { await log.close(); lock.release(); }
		throw error;
	}
	const connectionFile = join(dataDirectory, CONNECTION_FILE);
	writeFileSync(connectionFile, JSON.stringify({ port, token, pid: process.pid, startedAt: Date.now() }, null, '\t'), { mode: 0o600 });
	// 先把 runtime.json 写出来，桌面壳可以马上导航到网页端；文件监听随后开始。
	runtime.memberFolders.watch();
	runtime.skills.watch();
	runtime.mcp.watch();
	runtime.customTools.watch();
	runtime.external.watch();
	runtime.runs.start(() => runtime.reminders.start());
	void runtime.tunnel.sync();
	writeSavedPort(savedPortFile, port);
	console.log(`Reman Runtime 已启动，数据目录 ${dataDirectory}`);
	if (runtime.unattended.enabled) console.log('REMAN_AUTO_APPROVE=1：无人值守已开启，工具审批自动通过，终端接管请求自动拒绝');
	if (remrt || process.env['REMAN_DESKTOP'] !== '1') console.log(`在浏览器里打开: http://127.0.0.1:${port}/#token=${token}`);
	log.write('runtime.started', { port });

	// 任何退出的路径都尽量把锁放开（进程被强杀时由系统放）。
	process.on('exit', () => lock.release());

	let stopping = false;
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		runtime.runs.stopDispatch();
		rmSync(connectionFile, { force: true });
		lock.markStopping();
		await server.close();
		try { await runtime.close(); } finally { await log.close(); lock.release(); }
		process.exit(0);
	};
	if (shutdownOnStdin) {
		process.stdin.once('end', () => void stop());
		process.stdin.resume();
	}
	process.on('SIGINT', () => void stop());
	process.on('SIGTERM', () => void stop());
}

/** 读取保存的访问令牌；没有时生成一个并保存。 */
function accessToken(path: string): string {
	if (existsSync(path)) {
		const saved = readFileSync(path, 'utf8').trim();
		if (saved) return saved;
	}
	const token = randomBytes(32).toString('base64url');
	writeFileSync(path, token, { mode: 0o600 });
	return token;
}



main().catch(error => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
