import type { Sandbox } from '../sandbox/sandbox.ts';
import type { ShellLocator } from '../shells/shells.ts';
import type { Workspaces } from '../members/workspaces.ts';

export interface IShellInfo {
	readonly label: string;
	readonly syntax: string;
	readonly hint: string | null;
}

export interface IEnvironmentState {
	readonly os: string;
	readonly shell: IShellInfo;
	readonly directory: string;
	readonly hasShell: boolean;
	readonly sandbox: boolean;
}

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

export const SHELL_SANDBOX_RULES = [
	'- Shell sandbox: Enabled for the shell tool only. It does not apply to terminals.',
	'- Only the working directory is writable. Some files cannot be read.',
	'- When a command ends, its child processes end with it. For long-running programs, use background: true instead of & or nohup.',
].join('\n');

export function describeSandbox(enabled: boolean): string {
	return enabled ? SHELL_SANDBOX_RULES : '- Shell sandbox: Disabled';
}

/** 采集当前环境，渲染时只使用显式传入的状态。 */
export class Environment {
	private readonly workspaces: Workspaces;
	private readonly shells: ShellLocator;
	private readonly sandbox: Pick<Sandbox, 'effectivePlacement'>;

	constructor(workspaces: Workspaces, shells: ShellLocator, sandbox: Pick<Sandbox, 'effectivePlacement'>) {
		this.workspaces = workspaces;
		this.shells = shells;
		this.sandbox = sandbox;
	}

	collect(memberId: string, hasShell: boolean): IEnvironmentState {
		const shell = this.shells.current();
		const directory = this.workspaces.directory(memberId, false);
		return {
			os: OS_NAMES[process.platform] ?? process.platform,
			shell: {
				label: shell.label,
				syntax: shell.kind === 'pwsh' || shell.kind === 'powershell' ? 'PowerShell' : shell.kind,
				hint: process.platform === 'win32' && shell.kind === 'bash' ? 'In bash, a Windows path such as E:\\a\\b is written /e/a/b.' : null,
			},
			directory, hasShell, sandbox: hasShell && this.sandbox.effectivePlacement(directory, shell.kind).sandboxed,
		};
	}

	describe(state: IEnvironmentState): string {
		const { shell } = state;
		const lines = ['# Runtime environment', `- Operating system: ${state.os}`, `- Shell: ${shell.label}; commands use ${shell.syntax} syntax.`];
		if (shell.hint) lines.push(`- ${shell.hint}`);
		lines.push(`- Working directory: ${state.directory}.`);
		if (state.hasShell) lines.push(describeSandbox(state.sandbox));
		return lines.join('\n');
	}
}
