import { ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { useChangeUnattended, useUnattended } from '../api/unattended.ts';
import type { InboxItem } from '../inbox/inbox.ts';
import { showNotice } from '../layout/uiState.ts';
import { errorMessage } from '../lib/errors.ts';
import { CheckMark } from '../ui/Checkbox.tsx';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { Switch } from '../ui/Switch.tsx';

function useModeControl() {
	const { data: mode, isError: failed, refetch: retry } = useUnattended();
	const { busy, change } = useChangeUnattended();
	const disable = () => {
		if (!mode?.enabled || busy) return;
		void change({ enabled: false, version: mode.version }).catch(error => showNotice(`关闭无人值守失败：${errorMessage(error)}`));
	};
	return { mode, failed, retry, busy, change, disable };
}

/** 收起概况栏后仍能看到当前模式。这里只有关闭动作，不会误触开启。 */
export function UnattendedIndicator() {
	const { mode, busy, disable, failed, retry } = useModeControl();
	if (!mode?.enabled && !failed) return null;
	const unknown = !mode?.enabled;
	return (
		<button
			type="button" disabled={busy} aria-label={unknown ? '重新读取无人值守状态' : '关闭无人值守'}
			title={unknown ? '无法读取无人值守状态，点击重试' : '无人值守已开启，所有工具审批将自动通过。点击关闭'}
			onClick={unknown ? () => void retry() : disable}
			className="flex size-12 flex-col items-center justify-center gap-0.5 rounded-lg text-warning transition-colors hover:bg-warning/10 disabled:opacity-50"
		>
			<ShieldOff size={20} />
			<span className="text-[11px] leading-none">{unknown ? '未知' : '自动'}</span>
		</button>
	);
}

/** 打开确认框时固定这批审批的编号，不把之后新来的请求也一并允许。 */
export function UnattendedSwitch({ items }: { items: readonly InboxItem[] }) {
	const { mode, busy, change, disable, failed, retry } = useModeControl();
	const [pending, setPending] = useState<number[]>();
	const [checked, setChecked] = useState(false);
	const [error, setError] = useState<string>();
	if (failed && !mode?.enabled) {
		return <button type="button" className="ml-auto text-xs text-danger" onClick={() => void retry()}>无人值守状态读取失败，重试</button>;
	}
	const toggle = (enabled: boolean) => {
		if (!mode || busy) return;
		if (!enabled) return disable();
		setError(undefined);
		setChecked(false);
		setPending(items.flatMap(item => item.kind === 'approval' ? [item.approval.approvalId] : []));
	};
	const confirm = async () => {
		if (!mode || !pending || busy) return;
		setError(undefined);
		try {
			await change({ version: mode.version, enabled: true, approveIds: checked ? pending : [] });
			setPending(undefined);
		} catch (caught) {
			setError(errorMessage(caught));
		}
	};
	return (
		<div className="ml-auto flex shrink-0 items-center gap-2">
			<label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-fg-2">
				无人值守
				<Switch label="无人值守" checked={mode?.enabled ?? false} disabled={!mode || busy} onChange={toggle} />
			</label>
			<ConfirmDialog
				open={pending !== undefined}
				onOpenChange={open => { if (!open && !busy) setPending(undefined); }}
				title="开启无人值守？"
				detail={(
					<div className="space-y-3 leading-relaxed">
						<p>当前运行时所有 AI 成员的新审批将自动通过，包括读取密钥、修改运行时数据或 Git 钩子和配置。</p>
						<p>现有和新增的终端接管请求将自动拒绝，不影响你已接管的终端。</p>
						<p>保留审批记录，工具权限和沙箱设置不变。关闭页面后仍生效，重启运行时后恢复启动设置。</p>
						{pending && pending.length > 0 && (
							<button type="button" role="checkbox" aria-checked={checked} disabled={busy} onClick={() => setChecked(!checked)} className="flex min-h-9 items-center gap-2 text-left font-medium text-fg">
								<CheckMark checked={checked} />同时允许待处理的 {pending.length} 项工具审批
							</button>
						)}
					</div>
				)}
				confirmLabel="开启无人值守" onConfirm={() => void confirm()} busy={busy} error={error}
			/>
		</div>
	);
}
