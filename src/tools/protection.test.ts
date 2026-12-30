import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { temporaryDirectory } from '../testing.ts';
import { commandWords } from './command/commandApproval.ts';
import { DataProtection } from './protection.ts';

test('受保护的范围：数据目录里除了 workspaces 都算，读也要审批的（令牌和密钥、成员浏览器的数据、数据库）、整个数据目录单独说明；通过符号链接指进去的也算', async t => {
	const data = temporaryDirectory(t);
	const protection = new DataProtection({
		dataDirectory: data, workspacesDirectory: join(data, 'workspaces'), membersDirectory: join(data, 'members'), skillsDirectory: join(data, 'skills'),
		eventRoutesDirectory: join(data, 'event-routes'),
		customToolsDirectory: join(data, 'custom-tools'), resourcesDirectory: join(data, 'resources'), toolOutputsDirectory: join(data, 'tool-outputs'),
	});
	const touch = async (path: string) => {
		const result = await protection.touch(path);
		return result && `${result.kind}/${result.reason}`;
	};
	assert.equal(await touch(join(data, 'members', '林舟', 'member.json')), 'protected/修改成员配置：林舟');
	assert.equal(await touch(join(data, 'members', 'INDEX.md')), 'protected/修改运行时的数据：members/INDEX.md');
	assert.equal(await touch(join(data, 'skills', 'notes', 'SKILL.md')), 'protected/修改技能：notes');
	assert.equal(await touch(join(data, 'event-routes', 'ci-failure.js')), 'protected/修改事件路由：ci-failure');
	assert.equal(await touch(join(data, 'event-logs', '2026-11-02.jsonl')), 'protected/修改运行时的数据：event-logs/2026-11-02.jsonl');
	assert.equal(await touch(join(data, 'browsers', 'M_1', 'Cookies')), 'sensitive/涉及成员浏览器的数据：browsers/M_1/Cookies');
	assert.equal(await touch(join(data, 'debug', 'model-requests', 'request.json')), 'sensitive/涉及模型请求调试数据：debug/model-requests/request.json');
	assert.equal(await touch(join(data, 'runtime.sqlite-wal')), 'sensitive/涉及全部对话数据：runtime.sqlite-wal');
	assert.equal(await touch(join(data, 'runtime.sqlite.bak')), 'sensitive/涉及全部对话数据：runtime.sqlite.bak');
	assert.equal(await touch(join(data, 'secret-key')), 'sensitive/涉及运行时的令牌和密钥：secret-key');
	assert.equal(await touch(join(data, 'models.json')), 'protected/修改运行时的数据：models.json');
	// 资源文件和工具结果文件：受保护，但标了 readable（看不出读写的命令参数碰到它们不算）。
	assert.equal(await touch(join(data, 'resources', 'attachments', 'A1', 'image.png')), 'protected/修改运行时的数据：resources/attachments/A1/image.png');
	assert.equal(await touch(join(data, 'tool-outputs', 'builtin', 'shell', 'out.txt')), 'protected/修改运行时的数据：tool-outputs/builtin/shell/out.txt');
	assert.equal((await protection.touch(join(data, 'resources', 'attachments', 'A1', 'image.png')))?.readable, true);
	assert.equal((await protection.touch(join(data, 'tool-outputs', 'builtin', 'shell', 'out.txt')))?.readable, true);
	assert.equal((await protection.touch(join(data, 'models.json')))?.readable, undefined);
	assert.equal((await protection.touch(join(data, 'secret-key')))?.readable, undefined);
	assert.equal(await touch(join(data, 'access-token')), 'sensitive/涉及运行时的令牌和密钥：access-token');
	assert.equal(await touch(data), `sensitive/涉及整个数据目录：${data}`);
	assert.equal(await touch(dirname(data)), `sensitive/涉及整个数据目录：${dirname(data)}`);
	assert.equal(await touch(join(data, 'workspaces', 'M_1', 'members', 'a.txt')), undefined);
	assert.equal(await touch(join(temporaryDirectory(t), 'secret-key')), undefined);
	assert.equal(await new DataProtection().touch(join(data, 'secret-key')), undefined);

	// 任何仓库的 git 钩子和配置也受保护，仓库里其他文件照常；它们不算数据目录里的文件。
	const repository = join(temporaryDirectory(t), 'repo');
	assert.equal(await touch(join(repository, '.git', 'config')), 'protected/修改 git 的钩子和配置：repo/.git/config');
	assert.equal(await touch(join(repository, '.git', 'hooks', 'pre-commit')), 'protected/修改 git 的钩子和配置：repo/.git/hooks/pre-commit');
	assert.equal(await touch(join(repository, '.git')), 'protected/修改 git 的钩子和配置：repo/.git');
	assert.equal(await touch(join(repository, '.git', 'index')), undefined);
	assert.equal(await touch(join(repository, 'src', 'config')), undefined);
	assert.equal(await protection.isProtected(join(repository, '.git', 'config')), false);

	// 工作目录里的链接指到成员目录：按真实路径算。
	mkdirSync(join(data, 'members', '林舟'), { recursive: true });
	mkdirSync(join(data, 'workspaces', 'M_1'), { recursive: true });
	symlinkSync(join(data, 'members'), join(data, 'workspaces', 'M_1', 'link'), 'junction');
	assert.equal(await touch(join(data, 'workspaces', 'M_1', 'link', '林舟', 'prompt.md')), 'protected/修改成员配置：林舟');

	// resources 下的链接指到仓库：readable 不能盖住 git 钩子和配置的保护。
	mkdirSync(join(data, 'workspaces', 'M_1', 'repo', '.git'), { recursive: true });
	mkdirSync(join(data, 'resources'), { recursive: true });
	symlinkSync(join(data, 'workspaces', 'M_1', 'repo'), join(data, 'resources', 'repo-link'), 'junction');
	const linkedGit = await protection.touch(join(data, 'resources', 'repo-link', '.git', 'config'));
	assert.equal(linkedGit?.kind, 'protected');
	assert.equal(linkedGit?.reason, '修改 git 的钩子和配置：repo-link/.git/config');
	assert.equal(linkedGit?.readable, undefined);
	assert.equal((await protection.touch(join(data, 'resources', 'repo-link', 'README.md')))?.readable, true);
});

test('成员文件夹里的 member.json：成员目录内算、别的项目里的同名文件不算；通过链接指进去的也算；文件名大小写只在不区分大小写的系统上忽略', async t => {
	const data = temporaryDirectory(t);
	const directories = {
		dataDirectory: data, workspacesDirectory: join(data, 'workspaces'), membersDirectory: join(data, 'members'), skillsDirectory: join(data, 'skills'),
		eventRoutesDirectory: join(data, 'event-routes'),
		customToolsDirectory: join(data, 'custom-tools'), resourcesDirectory: join(data, 'resources'), toolOutputsDirectory: join(data, 'tool-outputs'),
	};
	const protection = new DataProtection(directories);
	mkdirSync(join(data, 'members', '林舟'), { recursive: true });
	mkdirSync(join(data, 'workspaces', 'M_1', 'node_modules', 'pkg'), { recursive: true });
	assert.equal(await protection.isMemberDefinition(join(data, 'members', '林舟', 'member.json')), true);
	// 还没建出来的文件也算：真实路径找最近存在的上级。
	assert.equal(await protection.isMemberDefinition(join(data, 'members', '新成员', 'member.json')), true);
	assert.equal(await protection.isMemberDefinition(join(data, 'workspaces', 'M_1', 'node_modules', 'pkg', 'member.json')), false);
	assert.equal(await protection.isMemberDefinition(join(data, 'members', '林舟', 'prompt.md')), false);
	assert.equal(await protection.isMemberDefinition(join(data, 'members', '林舟')), false);
	assert.equal(await new DataProtection().isMemberDefinition(join(data, 'members', '林舟', 'member.json')), false);

	// Windows 和 macOS 默认不区分文件名大小写；Linux 上 Member.JSON 是另一个文件，不当成员配置。
	const insensitive = process.platform === 'win32' || process.platform === 'darwin';
	assert.equal(await protection.isMemberDefinition(join(data, 'members', '林舟', 'Member.JSON')), insensitive);

	// 工作目录里的链接指到成员目录：按真实路径算。
	symlinkSync(join(data, 'members'), join(data, 'workspaces', 'M_1', 'link'), 'junction');
	assert.equal(await protection.isMemberDefinition(join(data, 'workspaces', 'M_1', 'link', '林舟', 'member.json')), true);
	assert.equal(await protection.isMemberDefinition(join(data, 'workspaces', 'M_1', 'link', '林舟', 'Member.JSON')), insensitive);
});

test('PowerShell 命令里可能是路径的词：去掉引号，取等号后面的部分，通配符取前面的目录，含变量的跳过', () => {
	assert.deepEqual(commandWords(`cat "E:\\DATA\\a b\\models.json" && rm -rf ./x;echo hi>out.txt`), ['cat', 'E:\\DATA\\a b\\models.json', 'rm', '-rf', './x', 'echo', 'hi', 'out.txt']);
	assert.deepEqual(commandWords('grep --file=../../models.json -r key ../../*'), ['grep', '--file=../../models.json', '../../models.json', '-r', 'key', '../../']);
	assert.deepEqual(commandWords('ls *.json; cat $HOME/x %APPDATA%\\y; Get-Content -Path \'C:\\a\\[b].txt\''), ['ls', '.', 'cat', 'Get-Content', '-Path', 'C:/a/']);
	// 根目录下的通配符算根目录，不是当前目录。
	assert.deepEqual(commandWords('Get-ChildItem /* C:\\*'), ['Get-ChildItem', '/', 'C:/']);
});
