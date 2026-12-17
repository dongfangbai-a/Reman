import { homedir } from 'node:os';

/**
 * 运行时进程的 HOME。桌面壳（Tauri）和 cmd 启动的运行时没有这个变量，只有 Git Bash 里才有；
 * bash 没有 HOME 时 ~ 会变成当前目录，交互式终端的历史文件（$HOME/.bash_history）也会写进终端的工作目录。
 * 没有时补成用户主目录（os.homedir()，Windows 上是 USERPROFILE），和从 Git Bash 启动时一致。
 */
export function ensureHome(env: NodeJS.ProcessEnv = process.env): void {
	if (!env['HOME']) env['HOME'] = homedir();
}
