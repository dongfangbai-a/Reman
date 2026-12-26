import { useQueryClient } from '@tanstack/react-query';
import { Clock3 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { IScheduledRetry } from '../../../src/runs/scheduling.ts';
import { api, ApiError } from '../api/client.ts';
import { queryKeys } from '../api/keys.ts';
import { errorMessage } from '../lib/errors.ts';
import { fullTime } from '../lib/format.ts';
import { Button } from '../ui/Button.tsx';
import { Dialog, Field, INPUT_CLASS } from '../ui/Dialog.tsx';

const PRESETS = [[5, '5 分'], [15, '15 分'], [30, '30 分'], [60, '1 小时'], [120, '2 小时'], [360, '6 小时']] as const;

function useClock(enabled: boolean) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!enabled) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [enabled]);
	return now;
}

function timeLabel(at: number) {
	return `${fullTime(at)}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
}

export function ScheduledRetryButton({ plan, onClick }: { plan: IScheduledRetry; onClick: () => void }) {
	const queryClient = useQueryClient();
	const now = useClock(true);
	const remaining = Math.max(0, Math.ceil((plan.dueAt - now) / 1000));
	useEffect(() => {
		if (remaining === 0) void queryClient.invalidateQueries({ queryKey: queryKeys.memberStates });
	}, [remaining, plan.revision, queryClient]);
	const short = remaining === 0 ? '待检' : remaining < 60 ? `${remaining}秒` : `${Math.ceil(remaining / 60)}分`;
	const label = remaining === 0 ? '等待检查' : `${short}后检查重试`;
	return (
		<button type="button" aria-label={`查看定时重试，${label}`} title={`${label} · ${timeLabel(plan.dueAt)}`}
			onClick={onClick} className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-accent hover:bg-hover @max-[25rem]:px-0.5">
			<Clock3 size={15} aria-hidden />
			<span className="@max-[25rem]:hidden">{label}</span>
			<span aria-hidden className="@min-[25rem]:hidden">{short}</span>
		</button>
	);
}

export function ScheduledRetryDialog({ memberId, plan, onClose }: { memberId: string; plan: IScheduledRetry | null; onClose: () => void }) {
	const queryClient = useQueryClient();
	const [edit, setEdit] = useState<{ revision: string | null } | null>(() => plan ? null : { revision: null });
	const [minutes, setMinutes] = useState('60');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const now = useClock(true);
	const amount = Number(minutes);
	const due = now + amount * 60_000;
	const valid = /^\d+$/.test(minutes) && Number.isSafeInteger(amount) && amount > 0 && Number.isSafeInteger(due) && due <= 8_640_000_000_000_000;
	const remaining = plan ? Math.max(0, Math.ceil((plan.dueAt - now) / 1000)) : 0;
	const update = async (cancel = false) => {
		setBusy(true);
		setError(undefined);
		try {
			const path = `/v1/members/${memberId}/scheduled-retry`;
			const expectedRevision = cancel ? plan?.revision : edit?.revision ?? null;
			await api(cancel ? 'DELETE' : 'PUT', path, { expectedRevision, ...(cancel ? {} : { minutes: amount }) });
			await queryClient.invalidateQueries({ queryKey: queryKeys.memberStates });
			onClose();
		} catch (caught) {
			setError(errorMessage(caught));
			await queryClient.invalidateQueries({ queryKey: queryKeys.memberStates });
			if (caught instanceof ApiError && caught.code === 'scheduled_retry_conflict') setEdit(null);
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog open onOpenChange={open => { if (!open) onClose(); }} title="定时重试">
			{plan && !edit ? (
				<div className="space-y-3 text-sm">
					<div><time dateTime={new Date(plan.dueAt).toISOString()}>{timeLabel(plan.dueAt)}</time></div>
					<div className="text-fg-3">{remaining === 0 ? '等待检查' : `剩余 ${Math.floor(remaining / 60)} 分 ${remaining % 60} 秒`}</div>
					<div className="flex flex-wrap justify-end gap-2">
						<Button disabled={busy} onClick={() => void update(true)}>取消定时</Button>
						<Button disabled={busy} onClick={() => setEdit({ revision: plan.revision })}>修改时间</Button>
					</div>
				</div>
			) : edit ? (
				<form className="space-y-3" onSubmit={event => { event.preventDefault(); if (valid && !busy) void update(); }}>
					<div className="flex flex-wrap gap-2">{PRESETS.map(([value, label]) => <Button key={value} type="button" aria-pressed={amount === value} onClick={() => setMinutes(String(value))}>{label}</Button>)}</div>
					<Field label="自定义分钟" hint={valid ? timeLabel(due) : '请输入正整数分钟'}>
						<input className={INPUT_CLASS} inputMode="numeric" value={minutes} onChange={event => setMinutes(event.target.value)} />
					</Field>
					<p className="text-xs text-fg-3">到时检查一次，若当时可以重试，就启动一次新运行。运行时未启动时，将在下次启动后检查。</p>
					<div className="flex justify-end"><Button type="submit" variant="primary" disabled={!valid || busy}>保存</Button></div>
				</form>
			) : <p className="text-sm text-fg-3">当前没有定时重试。</p>}
			{error && <p role="alert" className="mt-3 text-xs text-danger">{error}</p>}
		</Dialog>
	);
}
