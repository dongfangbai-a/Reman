import { open } from '@tauri-apps/plugin-dialog';
import clsx from 'clsx';
import { ChevronLeft, ExternalLink, FolderOpen, LoaderCircle, Monitor, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { errorMessage } from '../lib/errors.ts';
import { Button, IconButton } from '../ui/Button.tsx';
import { CenteredMessage } from '../ui/CenteredMessage.tsx';
import { CopyablePath } from '../ui/CopyablePath.tsx';
import { ConfirmDialog, Dialog, Field, INPUT_CLASS } from '../ui/Dialog.tsx';
import { isDesktop } from './platform.ts';
import {
	addRuntime, canEditInstance, canRemoveInstance, canStartInstance, MAX_RUNNING_RUNTIMES, openRuntimeInBrowser, portLabel,
	removeRuntime, runningCount, runtimeReturnPath, shortDataDir, startAndSwitchRuntime, startRuntime, statusLabel, stopRuntime, switchRuntime, updateRuntime,
	type IRuntimeInstance,
} from './runtimes.ts';
import { useRuntimes } from './useRuntimes.ts';

/** 桌面端的实例管理页：只在桌面壳里有意义，浏览器里给一句提示。 */
export function RuntimesPage() {
	if (!isDesktop()) return <CenteredMessage title="仅在桌面端可用" detail="运行时管理页用于管理桌面端启动的多个运行时实例。" />;
	return <DesktopRuntimes />;
}

type Action = 'start' | 'startSwitch' | 'switch' | 'stop' | 'browser';

function DesktopRuntimes() {
	const { instances, error, reload } = useRuntimes();
	const navigate = useNavigate();
	const backTo = runtimeReturnPath(useLocation().state);
	const [actionError, setActionError] = useState<string>();
	const [busy, setBusy] = useState<{ id: string; action: Action }>();
	const [form, setForm] = useState<{ mode: 'add' } | { mode: 'edit'; instance: IRuntimeInstance }>();
	const [removing, setRemoving] = useState<IRuntimeInstance>();
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState<string>();

	if (error && !instances) {
		return <CenteredMessage title="读取运行时列表失败" detail={error} action={{ label: '重试', onClick: reload }} />;
	}
	if (!instances) return <CenteredMessage title="正在读取运行时…" />;

	const running = runningCount(instances);
	const limitReached = running >= MAX_RUNNING_RUNTIMES;
	const run = async (id: string, action: Action, work: () => Promise<unknown>) => {
		setActionError(undefined);
		setBusy({ id, action });
		try {
			await work();
			reload();
		} catch (reason) {
			setActionError(errorMessage(reason));
		} finally {
			setBusy(undefined);
		}
	};
	const openRemove = (instance: IRuntimeInstance) => {
		setRemoveError(undefined);
		setRemoving(instance);
	};
	const confirmRemove = async () => {
		if (!removing || removeBusy) return;
		setRemoveError(undefined);
		setRemoveBusy(true);
		try {
			await removeRuntime(removing.id);
			setRemoving(undefined);
			reload();
		} catch (reason) {
			setRemoveError(errorMessage(reason));
		} finally {
			setRemoveBusy(false);
		}
	};

	return (
		<div className="h-full overflow-y-auto bg-page">
			<div className="mx-auto max-w-3xl px-4 py-6 md:px-8 md:py-8">
				<Button className="mb-4" onClick={() => navigate(backTo)} title="返回上一页">
					<ChevronLeft size={15} aria-hidden />返回
				</Button>
				<header className="mb-6 flex flex-wrap items-start gap-3">
					<div className="min-w-0 flex-1">
						<h1 className="text-xl font-semibold">运行时</h1>
						<p className="mt-1 text-[13px] text-fg-2">
							每个实例使用独立的数据目录和端口，成员、模型配置和设置互不影响。最多同时运行 {MAX_RUNNING_RUNTIMES} 个实例（含默认运行时）。
						</p>
					</div>
					<Button variant="primary" onClick={() => setForm({ mode: 'add' })}>
						<Plus size={15} aria-hidden />新增实例
					</Button>
				</header>

				<div className="mb-4 flex items-center gap-2 text-xs text-fg-3">
					<span className={clsx('inline-block size-2 rounded-full', limitReached ? 'bg-warning' : 'bg-success')} aria-hidden />
					<span>已占用 {running} / {MAX_RUNNING_RUNTIMES}</span>
					{limitReached && <span className="text-warning">已达到上限，启动新实例前请先停止一个</span>}
				</div>

				{actionError && (
					<div className="mb-4 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[13px] text-danger" role="alert">{actionError}</div>
				)}

				<div className="space-y-3">
					{instances.map(instance => (
						<InstanceCard
							key={instance.id}
							instance={instance}
							instances={instances}
							limitReached={limitReached}
							busy={busy?.id === instance.id ? busy.action : undefined}
							anyBusy={busy?.id === instance.id}
							onStart={() => void run(instance.id, 'start', () => startRuntime(instance.id))}
							onStartAndSwitch={() => void run(instance.id, 'startSwitch', () => startAndSwitchRuntime(instance.id))}
							onSwitch={() => void run(instance.id, 'switch', () => switchRuntime(instance.id))}
							onStop={() => void run(instance.id, 'stop', () => stopRuntime(instance.id))}
							onBrowser={() => void run(instance.id, 'browser', () => openRuntimeInBrowser(instance.id))}
							onEdit={() => setForm({ mode: 'edit', instance })}
							onRemove={() => openRemove(instance)}
						/>
					))}
				</div>
			</div>

			{form && (
				<RuntimeFormDialog
					instance={form.mode === 'edit' ? form.instance : undefined}
					onClose={() => setForm(undefined)}
					onSaved={() => {
						setForm(undefined);
						reload();
					}}
				/>
			)}

			<ConfirmDialog
				open={removing !== undefined}
				onOpenChange={open => {
					if (!open && !removeBusy) setRemoving(undefined);
				}}
				title="删除运行时实例"
				detail={removing && (
					<>
						将从列表移除「{removing.name}」。
						{removing.status === 'running' && '它正在运行，会先被停止。'}
						数据目录 <span className="break-all font-mono text-xs">{removing.dataDir}</span> 不会被删除。
					</>
				)}
				confirmLabel={removeBusy ? '删除中…' : '删除'}
				busy={removeBusy}
				error={removeError}
				onConfirm={() => void confirmRemove()}
			/>
		</div>
	);
}

function InstanceCard({ instance, instances, limitReached, busy, anyBusy, onStart, onStartAndSwitch, onSwitch, onStop, onBrowser, onEdit, onRemove }: {
	instance: IRuntimeInstance;
	instances: readonly IRuntimeInstance[];
	limitReached: boolean;
	busy: Action | undefined;
	anyBusy: boolean;
	onStart: () => void;
	onStartAndSwitch: () => void;
	onSwitch: () => void;
	onStop: () => void;
	onBrowser: () => void;
	onEdit: () => void;
	onRemove: () => void;
}) {
	const running = instance.status === 'running';
	const starting = instance.status === 'starting';
	const stopping = instance.status === 'stopping';
	const failed = instance.status === 'failed';
	const limitTitle = limitReached ? `最多同时运行 ${MAX_RUNNING_RUNTIMES} 个运行时实例，请先停止一个` : undefined;
	const startAllowed = canStartInstance(instances, instance.id);
	const editable = canEditInstance(instance);
	const removable = canRemoveInstance(instance);
	return (
		<section
			aria-label={instance.name}
			className={clsx('rounded-xl border bg-raised p-4', instance.active ? 'border-accent' : 'border-line')}
		>
			<div className="flex flex-wrap items-start gap-3">
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<StatusDot status={instance.status} />
						<span className="min-w-0 truncate font-medium">{instance.name}</span>
						{instance.isDefault && <span className="tag">默认</span>}
						{instance.active && <span className="rounded border border-accent/40 bg-accent-soft px-1.5 text-[11px] leading-4 text-accent">当前</span>}
						<span className="text-xs text-fg-3">{statusLabel(instance.status)}</span>
					</div>
					<div className="mt-2 min-w-0">
						<CopyablePath path={instance.dataDir} display={shortDataDir(instance.dataDir)} />
					</div>
					<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-3">
						<span>{portLabel(instance)}</span>
						{running && instance.pid !== null && <span>进程 {instance.pid}</span>}
					</div>
					{failed && instance.error && (
						<div className="mt-2 flex items-start gap-1.5 text-xs text-danger" role="alert">
							<span className="break-all">{instance.error}</span>
						</div>
					)}
				</div>
				<div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
					{starting || stopping ? (
						<span className="flex items-center gap-1.5 text-xs text-fg-3"><LoaderCircle size={13} className="animate-spin" aria-hidden />{stopping ? '正在停止…' : '正在启动…'}</span>
					) : running ? (
						<>
							{!instance.active && (
								<Button variant="primary" disabled={anyBusy} onClick={onSwitch}>
									<Monitor size={13} aria-hidden />{busy === 'switch' ? '切换中…' : '切换到桌面端'}
								</Button>
							)}
							<Button disabled={anyBusy} onClick={onBrowser}>
								<ExternalLink size={13} aria-hidden />{busy === 'browser' ? '打开中…' : '浏览器打开'}
							</Button>
							<Button disabled={instance.active || anyBusy} title={instance.active ? '当前正在使用的运行时不能停止，请先切换到其他运行时' : undefined} onClick={onStop}>
								<Square size={13} aria-hidden />{busy === 'stop' ? '停止中…' : '停止'}
							</Button>
							{!instance.isDefault && <span className="mx-0.5 h-5 w-px bg-line" aria-hidden />}
							{!instance.isDefault && (
								<Button variant="ghost" disabled title={instance.active ? '当前运行时不能编辑，请先切换到其他运行时' : '请先停止再编辑'} onClick={onEdit}>
									<Pencil size={13} aria-hidden />编辑
								</Button>
							)}
							{!instance.isDefault && (
								<Button variant="ghost" className="text-danger" disabled={!removable || anyBusy} title={removable ? undefined : '当前正在使用的运行时不能删除'} onClick={onRemove}>
									<Trash2 size={13} aria-hidden />删除
								</Button>
							)}
						</>
					) : (
						<>
							<Button variant="primary" disabled={anyBusy || !startAllowed} title={limitTitle} onClick={onStartAndSwitch}>
								<Play size={13} aria-hidden />{busy === 'startSwitch' ? '启动中…' : '启动并切换'}
							</Button>
							<Button disabled={anyBusy || !startAllowed} title={limitTitle} onClick={onStart}>
								<Play size={13} aria-hidden />{busy === 'start' ? '启动中…' : '启动'}
							</Button>
							{!instance.isDefault && <span className="mx-0.5 h-5 w-px bg-line" aria-hidden />}
							{!instance.isDefault && (
								<Button variant="ghost" disabled={anyBusy || !editable} title={editable ? undefined : '当前状态不能编辑'} onClick={onEdit}>
									<Pencil size={13} aria-hidden />编辑
								</Button>
							)}
							{!instance.isDefault && (
								<Button variant="ghost" className="text-danger" disabled={anyBusy || !removable} onClick={onRemove}>
									<Trash2 size={13} aria-hidden />删除
								</Button>
							)}
						</>
					)}
				</div>
			</div>
		</section>
	);
}

function StatusDot({ status }: { status: IRuntimeInstance['status'] }) {
	const color = status === 'running' ? 'bg-success' : status === 'starting' ? 'bg-accent' : status === 'failed' ? 'bg-danger' : 'bg-fg-3';
	return <span className={clsx('inline-block size-2 shrink-0 rounded-full', color)} aria-hidden />;
}

function RuntimeFormDialog({ instance, onClose, onSaved }: { instance?: IRuntimeInstance; onClose: () => void; onSaved: () => void }) {
	const [name, setName] = useState(instance?.name ?? '');
	const [dataDir, setDataDir] = useState(instance?.dataDir ?? '');
	const [picking, setPicking] = useState(false);
	const [port, setPort] = useState(instance?.port != null ? String(instance.port) : '');
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);

	const browseDataDir = async () => {
		if (picking) return;
		setError(undefined);
		setPicking(true);
		try {
			const selected = await open({
				directory: true,
				multiple: false,
				title: '选择运行时数据目录',
				defaultPath: dataDir.trim() || undefined,
			});
			if (typeof selected === 'string') setDataDir(selected);
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setPicking(false);
		}
	};

	const save = async () => {
		if (busy) return;
		setError(undefined);
		const trimmedName = name.trim();
		if (!trimmedName) {
			setError('请填写实例名称');
			return;
		}
		const trimmedDir = dataDir.trim();
		if (!trimmedDir) {
			setError('请填写数据目录');
			return;
		}
		const portText = port.trim();
		let parsedPort: number | null = null;
		if (portText !== '') {
			const value = Number(portText);
			if (!Number.isInteger(value) || value < 1024 || value > 65535) {
				setError('端口应在 1024–65535 之间，留空表示自动');
				return;
			}
			parsedPort = value;
		}
		setBusy(true);
		try {
			const input = { name: trimmedName, dataDir: trimmedDir, port: parsedPort };
			if (instance) await updateRuntime(instance.id, input);
			else await addRuntime(input);
			onSaved();
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={open => !open && !busy && onClose()} title={instance ? '编辑实例' : '新增实例'} width="w-[520px]">
			<div className="space-y-4">
				<Field label="名称">
					<input
						aria-label="名称"
						value={name}
						onChange={event => setName(event.target.value)}
						placeholder="例如 演示"
						maxLength={30}
						className={INPUT_CLASS}
					/>
				</Field>
				<Field label="数据目录" hint="这个实例的数据都放在这里；不能和默认运行时或其他实例相同。目录不存在时启动会自动创建。">
					<div className="relative">
						<input
							aria-label="数据目录"
							value={dataDir}
							onChange={event => setDataDir(event.target.value)}
							placeholder="例如 D:\Reman 演示"
							title="运行时所在机器上的绝对路径"
							className={clsx(INPUT_CLASS, 'pr-9')}
						/>
						<IconButton label="选择目录" disabled={picking} onClick={() => void browseDataDir()} className="absolute right-0 top-0">
							{picking ? <LoaderCircle size={15} className="animate-spin" /> : <FolderOpen size={15} />}
						</IconButton>
					</div>
				</Field>
				<Field label="端口" optional hint="留空自动选择空闲端口；固定端口重启后保持不变，占用时启动会失败。">
					<input
						aria-label="端口"
						value={port}
						onChange={event => setPort(event.target.value.replace(/[^\d]/g, ''))}
						placeholder="自动"
						inputMode="numeric"
						className={INPUT_CLASS}
					/>
				</Field>
			</div>
			{error && <div className="mt-4 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[13px] text-danger" role="alert">{error}</div>}
			<div className="mt-5 flex justify-end gap-2">
				<Button disabled={busy} onClick={onClose}>取消</Button>
				<Button variant="primary" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</Button>
			</div>
		</Dialog>
	);
}

