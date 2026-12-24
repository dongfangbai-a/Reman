import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { DesktopDownloads } from './DesktopDownloads.tsx';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { Check, ChevronDown, ChevronRight, Download, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api/client.ts';
import { Markdown } from '../chat/Markdown.tsx';
import type { IRestartMember, IRestartSnapshot, IRestartTask, IRestartTerminal } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { clockTime, formatSize } from '../lib/format.ts';
import { Button } from '../ui/Button.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { MenuContent, MenuItem, MenuSeparator } from '../ui/Menu.tsx';
import { updateProgress, updateStatusLabel, updateStatusTitle, updateDateLabel, type IDesktopUpdateStatus } from './update.ts';

const TOOL_LABELS: Readonly<Record<string, string>> = {
	shell: '执行命令',
	terminal: '终端',
	browser: '浏览器',
	write_file: '写入文件',
	edit_file: '修改文件',
	read_pdf: '读取 PDF',
	view_image: '查看图片',
};

const PHASE_LABELS: Readonly<Record<IRestartMember['phase'], string>> = {
	model: '正在请求模型',
	optimizing: '正在整理上下文',
	tools: '正在执行工具',
};

const COLLAPSED_WORK_SECTIONS = { members: false, tasks: false, terminals: false };

/** 桌面标题栏右侧的更新状态和帮助菜单，以及更新、重启确认、关于三个对话框。 */
export function DesktopUpdateControls() {
	const [status, setStatus] = useState<IDesktopUpdateStatus>();
	const [statusProblem, setStatusProblem] = useState<string>();
	const [updateOpen, setUpdateOpen] = useState(false);
	const [notesOpen, setNotesOpen] = useState(false);
	const [aboutOpen, setAboutOpen] = useState(false);
	const [version, setVersion] = useState<string>();
	const [actionError, setActionError] = useState<string>();
	const [actionBusy, setActionBusy] = useState(false);
	const [beginningRestart, setBeginningRestart] = useState(false);
	const [restartOpen, setRestartOpen] = useState(false);
	const [snapshot, setSnapshot] = useState<IRestartSnapshot>();
	const [restartError, setRestartError] = useState<string>();
	const [restartBusy, setRestartBusy] = useState(false);
	const confirmingRestart = useRef(false);
	const startingRestart = useRef(false);

	useEffect(() => {
		let disposed = false;
		let unlisten: (() => void) | undefined;
		void listen<IDesktopUpdateStatus>('update-state', event => {
			if (!disposed) {
				setStatus(event.payload);
				setStatusProblem(undefined);
			}
		}).then(stop => {
			if (disposed) stop();
			else unlisten = stop;
		}).catch(() => {
			if (!disposed) setStatusProblem('没能读取更新状态，请稍后重试。');
		});
		void invoke<IDesktopUpdateStatus>('get_update_state').then(next => {
			if (!disposed) setStatus(next);
		}).catch(() => {
			if (!disposed) setStatusProblem('没能读取更新状态，请稍后重试。');
		});
		return () => {
			disposed = true;
			unlisten?.();
		};
	}, []);

	useEffect(() => {
		if (!aboutOpen || version !== undefined) return;
		void getVersion().then(setVersion).catch(() => setVersion('未知'));
	}, [aboutOpen, version]);

	const checkForUpdates = async () => {
		setActionError(undefined);
		setStatusProblem(undefined);
		setNotesOpen(false);
		setAboutOpen(false);
		setUpdateOpen(true);
		setActionBusy(true);
		try {
			const next = await invoke<IDesktopUpdateStatus>('check_for_updates');
			setStatus(next);
			setStatusProblem(undefined);
		} catch {
			// 检查失败的原因已经由 update-state 事件给出，弹窗里只说人话，不把上游的英文错误直接铺在下面。
			setStatusProblem('没能检查更新，请稍后重试。');
		} finally {
			setActionBusy(false);
		}
	};

	const downloadUpdate = async () => {
		setActionError(undefined);
		setStatusProblem(undefined);
		setActionBusy(true);
		try {
			const next = await invoke<IDesktopUpdateStatus>('download_update');
			setStatus(next);
			setStatusProblem(undefined);
		} catch {
			// 同上：下载失败的原因只保留在状态里，界面显示翻译好的说明。
			setStatusProblem('更新下载没有完成，请稍后重试。');
		} finally {
			setActionBusy(false);
		}
	};

	const confirmAndInstall = async (snapshotId: string) => {
		await api('POST', '/v1/desktop/restart-intent/confirm', { snapshotId });
		await invoke('install_downloaded_update');
	};

	const beginRestart = async () => {
		if (beginningRestart || startingRestart.current) return;
		startingRestart.current = true;
		setActionError(undefined);
		setBeginningRestart(true);
		try {
			const { snapshot: next } = await api<{ snapshot: IRestartSnapshot }>('POST', '/v1/desktop/restart-intent');
			setSnapshot(next);
			setRestartError(undefined);
			// 没有会中断的工作就不必再弹一个确认窗口；用户点“立即重启并安装”已经是确认。
			if (!next.busy) {
				try {
					await confirmAndInstall(next.snapshotId);
				} catch (error) {
					setActionError(errorMessage(error));
					void api('DELETE', '/v1/desktop/restart-intent').catch(() => undefined);
				}
				return;
			}
			setUpdateOpen(false);
			setRestartOpen(true);
		} catch (error) {
			setActionError(errorMessage(error));
			// 请求可能已经到了运行时、只是响应没回来：尽力撤掉已经建立的确认。
			void api('DELETE', '/v1/desktop/restart-intent').catch(() => undefined);
		} finally {
			startingRestart.current = false;
			setBeginningRestart(false);
		}
	};

	const cancelRestart = () => {
		if (restartBusy) return;
		setRestartOpen(false);
		setSnapshot(undefined);
		setRestartError(undefined);
		void api('DELETE', '/v1/desktop/restart-intent').catch(error => setActionError(errorMessage(error)));
	};

	const confirmRestart = async () => {
		if (!snapshot || restartBusy || confirmingRestart.current) return;
		confirmingRestart.current = true;
		setRestartBusy(true);
		setRestartError(undefined);
		try {
			await confirmAndInstall(snapshot.snapshotId);
		} catch (error) {
			const message = errorMessage(error);
			confirmingRestart.current = false;
			setRestartError(message);
			setRestartBusy(false);
			// 确认过期时屏障可能已经不在了：重新拿一份当前工作的快照，让用户再确认一次。
			if (/重启确认已过期/.test(message)) {
				try {
					const { snapshot: next } = await api<{ snapshot: IRestartSnapshot }>('POST', '/v1/desktop/restart-intent');
					setSnapshot(next);
					setRestartError('刚才的确认已过期，已重新获取当前工作，请再确认一次。');
				} catch {
					// 预览也失败时保留上面的原因。
				}
			}
		}
	};

	const openUpdate = () => {
		setActionError(undefined);
		setUpdateOpen(true);
	};
	const openAbout = () => {
		setAboutOpen(true);
	};
	const openLogDirectory = () => {
		void invoke('open_log_directory').catch(error => console.error('打开日志目录失败：', error));
	};
	const openDataDirectory = () => {
		void invoke('open_data_directory').catch(error => console.error('打开数据目录失败：', error));
	};

	const label = updateStatusLabel(status);
	const title = updateStatusTitle(status);
	const updateError = actionError;
	const progress = updateProgress(status);

	return (
		<>
			<DropdownMenu.Root modal={false}>
				<DropdownMenu.Trigger asChild>
					<button
						type="button"
						className="flex h-full items-center px-2.5 text-xs text-fg-2 hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent"
						aria-label="帮助"
						title="帮助"
					>
						帮助
					</button>
				</DropdownMenu.Trigger>
				<MenuContent align="start" className="w-56">
					<MenuItem
						className="data-[disabled]:opacity-50"
						disabled={actionBusy || status?.phase === 'checking' || status?.phase === 'downloading' || status?.phase === 'downloaded'}
						onSelect={() => void checkForUpdates()}
					>
						{status?.phase === 'downloaded' ? '待重启安装' : status?.phase === 'downloading' ? '正在下载更新' : '检查更新'}
					</MenuItem>
					<MenuItem className="data-[disabled]:opacity-50" disabled={!status?.notes} onSelect={() => setNotesOpen(true)}>
						更新说明
					</MenuItem>
					<MenuItem onSelect={openLogDirectory}>日志目录</MenuItem>
					<MenuItem onSelect={openDataDirectory}>数据目录</MenuItem>
					<MenuSeparator />
					<MenuItem onSelect={openAbout}>关于 Reman</MenuItem>
				</MenuContent>
			</DropdownMenu.Root>
			<DesktopDownloads />
			<div aria-hidden className="min-w-0 flex-1" />
			{label && (
				<button
					type="button"
					className={clsx(
						'flex h-full min-w-0 items-center gap-1.5 px-2.5 text-xs hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent',
						status?.phase === 'error' ? 'text-danger' : status?.phase === 'downloaded' || status?.phase === 'available' ? 'text-accent' : 'text-fg-2 hover:text-fg',
					)}
					title={title}
					onClick={openUpdate}
				>
					<UpdateIcon status={status} />
					<span className="max-w-44 truncate">{label}</span>
				</button>
			)}
			<UpdateDialog
				open={updateOpen}
				status={status}
				error={updateError}
				problem={statusProblem}
				progress={progress}
				busy={actionBusy}
				beginningRestart={beginningRestart}
				onOpenChange={next => {
					if (!next && beginningRestart) return;
					setUpdateOpen(next);
					if (!next) setActionError(undefined);
				}}
				onCheck={() => void checkForUpdates()}
				onDownload={() => void downloadUpdate()}
				onRestart={() => void beginRestart()}
			/>
			<NotesDialog open={notesOpen} status={status} onOpenChange={setNotesOpen} />
			<AboutDialog open={aboutOpen} version={version} onOpenChange={setAboutOpen} />
			<RestartDialog
				open={restartOpen}
				snapshot={snapshot}
				version={status?.version ?? undefined}
				busy={restartBusy}
				error={restartError}
				onClose={cancelRestart}
				onConfirm={() => void confirmRestart()}
			/>
		</>
	);
}

function UpdateIcon({ status }: { status: IDesktopUpdateStatus | undefined }) {
	if (status?.phase === 'error') return <TriangleAlert size={13} className="shrink-0" aria-hidden />;
	if (status?.phase === 'downloading') return <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden />;
	if (status?.phase === 'downloaded') return <Check size={13} className="shrink-0" aria-hidden />;
	return <Download size={13} className="shrink-0" aria-hidden />;
}

function UpdateDialog({ open, status, error, problem, progress, busy, beginningRestart, onOpenChange, onCheck, onDownload, onRestart }: {
	open: boolean;
	status: IDesktopUpdateStatus | undefined;
	error: string | undefined;
	problem: string | undefined;
	progress: number | undefined;
	busy: boolean;
	beginningRestart: boolean;
	onOpenChange: (open: boolean) => void;
	onCheck: () => void;
	onDownload: () => void;
	onRestart: () => void;
}) {
	const phase = status?.phase ?? 'idle';
	const current = status?.currentVersion;
	const nextVersion = status?.version;
	const footer = (
		<div className="flex items-start gap-2 border-t border-line px-5 py-3">
			<div className="min-w-0 flex-1 whitespace-pre-wrap text-[13px] text-danger">{error ?? ''}</div>
			{phase === 'available' && <Button disabled={busy} onClick={onDownload}>{busy ? '正在下载…' : '下载更新'}</Button>}
			{(phase === 'error' || phase === 'idle' || phase === 'up-to-date') && (
				<Button disabled={busy} onClick={onCheck}>{busy ? '正在检查…' : '检查更新'}</Button>
			)}
			{phase === 'downloaded' && <Button variant="primary" disabled={busy || beginningRestart} onClick={onRestart}>{beginningRestart ? '正在准备…' : '立即重启并安装'}</Button>}
		</div>
	);
	return (
		<Dialog open={open} onOpenChange={onOpenChange} title="Reman 更新" width="w-[520px]" footer={footer} focusInput={false}>
			<div className="text-[13px] leading-6 text-fg-2">
				{phase === 'checking' && <div className="flex items-center gap-2"><LoaderCircle size={14} className="animate-spin text-accent" aria-hidden />正在检查更新…</div>}
				{phase === 'idle' && <div>{problem ?? '还没有检查更新。'}</div>}
				{phase === 'up-to-date' && <div>已是最新版本{current ? `（${current}）` : ''}。</div>}
				{phase === 'error' && (
					<div>
						<div className="font-medium text-fg">{status?.version ? '更新下载失败' : '检查更新失败'}</div>
					</div>
				)}
				{phase === 'available' && (
					<>
						<UpdateHeading version={nextVersion} date={updateDateLabel(status)} />
						<UpdateNotes notes={status?.notes} />
					</>
				)}
				{phase === 'downloading' && (
					<div>
						<div className="flex items-center gap-2 font-medium text-fg"><Download size={14} aria-hidden />正在下载更新…</div>
						{progress !== undefined && <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-selected"><div className="h-full rounded-full bg-accent" style={{ width: `${progress * 100}%` }} /></div>}
						<div className="mt-2 text-xs text-fg-3">{status?.downloadedBytes ? formatSize(status.downloadedBytes) : '0 B'}{status?.totalBytes ? ` / ${formatSize(status.totalBytes)}` : ''}</div>
					</div>
				)}
				{phase === 'downloaded' && (
					<>
						<UpdateHeading version={nextVersion} date={updateDateLabel(status)} />
						<UpdateNotes notes={status?.notes} />
					</>
				)}
			</div>
		</Dialog>
	);
}

/** 版本号、发布日期和 GitHub 上的 Release 链接。 */
function UpdateHeading({ version, date }: { version: string | null | undefined; date: string | undefined }) {
	return (
		<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
			<span className="font-medium text-fg">版本 {version ?? ''}</span>
			{date && <span className="text-xs text-fg-3">{date} 发布</span>}
			{version && (
				<a href={`https://github.com/dongfangbai-a/Reman/releases/tag/v${version}`} target="_blank" rel="noreferrer noopener" className="text-xs text-accent hover:underline">在 GitHub 上查看</a>
			)}
		</div>
	);
}

/** 更新说明按 Markdown 渲染（Release 正文里是列表、链接）；没有说明时明确写出来。 */
function UpdateNotes({ notes }: { notes: string | null | undefined }) {
	const text = notes?.trim();
	if (!text) return <div className="mt-4 text-xs text-fg-3">这个版本没有更新说明。</div>;
	return (
		<div className="mt-4 max-h-72 overflow-y-auto rounded-lg border border-line bg-page px-3 py-2 text-[13px] leading-6 text-fg-2">
			<Markdown text={text} />
		</div>
	);
}

function NotesDialog({ open, status, onOpenChange }: { open: boolean; status: IDesktopUpdateStatus | undefined; onOpenChange: (open: boolean) => void }) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange} title="更新说明" width="w-[520px]" focusInput={false}>
			<div className="mb-2 text-xs text-fg-3">{status?.version ? `版本 ${status.version}` : ''}</div>
			<UpdateNotes notes={status?.notes} />
		</Dialog>
	);
}

function AboutDialog({ open, version, onOpenChange }: { open: boolean; version: string | undefined; onOpenChange: (open: boolean) => void }) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange} title="关于 Reman" width="w-[360px]" focusInput={false}>
			<div className="flex flex-col items-center gap-1 py-3 text-center">
				<img src="/favicon.ico" alt="" className="mb-1 size-10" draggable={false} />
				<div className="text-base font-semibold">Reman</div>
				<div className="text-xs text-fg-3">版本 {version ?? '读取中…'}</div>
				<div className="mt-1 flex items-center gap-1.5 text-xs text-fg-3">
					<a href="https://github.com/dongfangbai-a/Reman" target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">GitHub 仓库</a>
					<span aria-hidden>·</span>
					<a href="https://github.com/dongfangbai-a/Reman/blob/main/LICENSE" target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">MIT 许可证</a>
				</div>
				<div className="text-[11px] text-fg-3">© 2026 东方白</div>
			</div>
		</Dialog>
	);
}

function RestartDialog({ open, snapshot, version, busy, error, onClose, onConfirm }: {
	open: boolean;
	snapshot: IRestartSnapshot | undefined;
	version: string | undefined;
	busy: boolean;
	error: string | undefined;
	onClose: () => void;
	onConfirm: () => void;
}) {
	const [expanded, setExpanded] = useState(COLLAPSED_WORK_SECTIONS);
	useEffect(() => {
		if (open) setExpanded(COLLAPSED_WORK_SECTIONS);
	}, [open]);
	const toggle = (key: keyof typeof COLLAPSED_WORK_SECTIONS) => {
		setExpanded(current => ({ ...current, [key]: !current[key] }));
	};
	const footer = (
		<div className="flex items-start gap-2 border-t border-line px-5 py-3">
			<div className="min-w-0 flex-1 whitespace-pre-wrap text-[13px] text-danger">{error ?? ''}</div>
			<Button variant="danger" disabled={busy || !snapshot} onClick={onConfirm}>{busy ? '正在重启…' : '立即重启并安装'}</Button>
		</div>
	);
	const work = snapshot ? snapshot.members.length + snapshot.tasks.length + snapshot.terminals.length : 0;
	return (
		<Dialog
			open={open}
			onOpenChange={next => { if (!next && !busy) onClose(); }}
			title="重启并安装更新"
			width="w-[560px]"
			footer={footer}
			focusInput={false}
		>
			<div className="text-[13px] leading-6 text-fg-2">
				{version && <div className="font-medium text-fg">版本 {version}</div>}
				{snapshot && work > 0 && (
					<div className={version ? 'mt-1' : ''}>重启会中断下面的工作{snapshot.terminals.length > 0 ? '，终端会关闭' : ''}。</div>
				)}
				{snapshot && work === 0 && <div className="mt-1">没有正在运行的工作。</div>}
			</div>
			{snapshot && snapshot.members.length > 0 && (
				<WorkSection title="正在运行的成员" count={snapshot.members.length} expanded={expanded.members} onToggle={() => toggle('members')}>
					{snapshot.members.map(member => <MemberRow key={member.memberId} member={member} />)}
				</WorkSection>
			)}
			{snapshot && snapshot.tasks.length > 0 && (
				<WorkSection title="后台任务" count={snapshot.tasks.length} expanded={expanded.tasks} onToggle={() => toggle('tasks')}>
					{snapshot.tasks.map(task => <TaskRow key={task.taskId} task={task} />)}
				</WorkSection>
			)}
			{snapshot && snapshot.terminals.length > 0 && (
				<WorkSection title="终端" count={snapshot.terminals.length} expanded={expanded.terminals} onToggle={() => toggle('terminals')}>
					{snapshot.terminals.map(terminal => <TerminalRow key={terminal.terminalId} terminal={terminal} />)}
				</WorkSection>
			)}
		</Dialog>
	);
}

function WorkSection({ title, count, expanded, onToggle, children }: {
	title: string;
	count: number;
	expanded: boolean;
	onToggle: () => void;
	children: ReactNode;
}) {
	return (
		<section className="mt-4">
			<button
				type="button"
				className="flex w-full items-center gap-1.5 py-1 text-left text-[13px] font-medium text-fg hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				aria-expanded={expanded}
				onClick={onToggle}
			>
				{expanded ? <ChevronDown size={14} className="shrink-0" aria-hidden /> : <ChevronRight size={14} className="shrink-0" aria-hidden />}
				<span>{title} · {count}</span>
			</button>
			{expanded && <ul className="mt-1 flex flex-col gap-1.5">{children}</ul>}
		</section>
	);
}

function MemberRow({ member }: { member: IRestartMember }) {
	return (
		<li className="rounded-md border border-line bg-page px-3 py-2">
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1 truncate text-[13px] font-medium">{member.name}</div>
				<div className="shrink-0 text-xs text-fg-3">{clockTime(member.since)}</div>
			</div>
			<div className="mt-0.5 text-xs text-fg-3">{member.waitingApproval ? '等待审批' : PHASE_LABELS[member.phase]}</div>
		</li>
	);
}

function TaskRow({ task }: { task: IRestartTask }) {
	return (
		<li className="rounded-md border border-line bg-page px-3 py-2">
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1 truncate text-[13px]">{task.memberName} · {TOOL_LABELS[task.toolName] ?? task.toolName}</div>
				<div className="shrink-0 text-xs text-fg-3">{clockTime(task.startedAt)}</div>
			</div>
		</li>
	);
}

function TerminalRow({ terminal }: { terminal: IRestartTerminal }) {
	return (
		<li className="rounded-md border border-line bg-page px-3 py-2">
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1 truncate text-[13px]">{terminal.title}</div>
				<div className="shrink-0 text-xs text-fg-3">{terminal.controller === 'user' ? '你在操作' : 'AI 在操作'}</div>
			</div>
			<div className="mt-0.5 break-all font-mono text-xs text-fg-3">{terminal.cwd}</div>
		</li>
	);
}
