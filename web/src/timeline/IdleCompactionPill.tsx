import * as Popover from '@radix-ui/react-popover';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Hourglass } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
	MAX_IDLE_COMPACTION_MINUTES, MAX_IDLE_COMPACTION_TOKENS, MIN_IDLE_COMPACTION_MINUTES, MIN_IDLE_COMPACTION_TOKENS, type IIdleCompaction,
} from '../../../src/members/idleCompaction.ts';
import { api } from '../api/client.ts';
import { queryKeys } from '../api/keys.ts';
import { useIdleCompaction } from '../api/member.ts';
import type { IMember } from '../api/types.ts';
import { errorMessage } from '../lib/errors.ts';
import { useNow } from '../lib/useNow.ts';
import { INPUT_CLASS } from '../ui/Dialog.tsx';
import { Switch } from '../ui/Switch.tsx';
import { describeIdleCompaction, type IIdleDescription } from './idleCompaction.ts';

const TONES = {
	off: 'border-line-strong text-fg-3 hover:bg-hover hover:text-fg-2',
	on: 'border-accent/40 text-fg-2 hover:bg-hover hover:text-fg',
	warn: 'border-warning/40 text-warning hover:bg-warning/10',
} as const;

/**
 * 数字输入框：改完失焦或按回车时提交；填错（不是整数、超出范围）不提交，退回原来的。
 * scale 是提交时乘上的倍数（阈值按千 token 填）；显示和填写都按这个单位，只收整数。
 */
function NumberField({ label, unit, value, scale, min, max, onCommit }: {
	label: string;
	unit: string;
	value: number;
	scale: number;
	min: number;
	max: number;
	onCommit: (value: number) => void;
}) {
	const shown = String(value / scale);
	const [text, setText] = useState(shown);
	// 用户改过这个输入框没有。没改过时失焦不提交，只把显示对齐到现在的值：
	// 正在输入时别的请求刷新了数据，不打断；提交后值变了（存上了，或没存上退回了实际值）就显示新的。
	const edited = useRef(false);
	useEffect(() => {
		if (!edited.current) setText(String(value / scale));
	}, [value, scale]);
	const commit = () => {
		if (!edited.current) {
			setText(String(value / scale));
			return;
		}
		edited.current = false;
		const parsed = Number(text);
		const scaled = parsed * scale;
		if (!text.trim() || !Number.isInteger(parsed) || scaled < min || scaled > max) {
			setText(String(value / scale));
			return;
		}
		if (scaled === value) {
			setText(String(value / scale));
			return;
		}
		onCommit(scaled);
	};
	return (
		<label className="block">
			<span className="text-xs text-fg-3">{label}</span>
			<span className="mt-1 flex items-center gap-1.5">
				<input
					type="number"
					inputMode="numeric"
					min={min / scale}
					max={max / scale}
					step={1}
					value={text}
					className={INPUT_CLASS}
					onChange={event => {
						edited.current = true;
						setText(event.target.value);
					}}
					onBlur={commit}
					onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
				/>
				<span className="shrink-0 text-xs text-fg-3">{unit}</span>
			</span>
		</label>
	);
}

/**
 * 时间线顶部的「过期前整理」：开关、阈值 M（千 token）和空闲时间 K（分钟），改了立刻保存。
 * 成员停止运行满 K 分钟、上下文达到 M 时，趁上游的缓存还没过期整理一次；每个成员默认不开。
 */
export function IdleCompactionPill({ member }: { member: IMember }) {
	const queryClient = useQueryClient();
	const status = useIdleCompaction(member.memberId, !member.deleted);
	const [open, setOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const data = status.data;
	// 控件用运行时返回的设置：保存后两个查询刷新有先后，只用成员数据会出现「字段旧值、说明新值」。
	const settings: IIdleCompaction = data ?? member.idleCompaction;
	// 成员停止运行后开始倒计时；暂停时也照常计时（到点发现暂停才作废）。
	const counting = !!data && data.enabled && data.chance && data.idleSince !== null;
	const tick = useNow(counting);
	// 计时器在成员运行期间是停的：刚开始倒计时的那一帧 tick 还是运行前的旧时间，直接取现在的时间。
	const now = counting ? Date.now() : tick;
	// 状态还在读取时先用默认文字，不闪「状态未知」；只有读不到才显示「状态未知」。
	const { label, tone }: IIdleDescription = data
		? describeIdleCompaction(data, now)
		: status.isError ? { label: '状态未知', tone: 'warn' } : { label: '过期前整理', tone: settings.enabled ? 'on' : 'off' };
	// 控件显示的值：没有保存中的请求时就是运行时返回的；保存中时是用户想要的值，改完立刻显示，不等保存返回。
	const [draft, setDraft] = useState(settings);
	// 连续改几项时（改完 M 接着改 K），后一项接着前一项算：队列里读它，不能从还没刷新的数据里取，否则前一项的改动会被盖掉。
	const intended = useRef(draft);
	const pending = useRef(0);
	const queue = useRef<Promise<void>>(Promise.resolve());
	// 渲染时的最新设置，保存失败时用它退回到运行时的实际值。
	const latest = useRef(settings);
	latest.current = settings;
	useEffect(() => {
		if (pending.current !== 0) return;
		intended.current = settings;
		setDraft(settings);
	}, [settings]);
	/** 改一项设置：按先后排队保存，控件不锁。 */
	const save = (patch: Partial<IIdleCompaction>) => {
		const next = { ...intended.current, ...patch };
		intended.current = next;
		setDraft(next);
		pending.current += 1;
		setSaving(true);
		setError(undefined);
		queue.current = queue.current.then(async () => {
			try {
				await api('PUT', `/v1/members/${member.memberId}/idle-compaction`, { enabled: next.enabled, tokens: next.tokens, idleMinutes: next.idleMinutes });
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: queryKeys.members }),
					queryClient.invalidateQueries({ queryKey: queryKeys.idleCompaction(member.memberId) }),
				]);
				// 存上了。每个请求带的是完整设置，这一个成功就等于把前面失败的那项也存了。
				setError(undefined);
			} catch (caught) {
				setError(errorMessage(caught));
				// 这一项没存上：排队的都跑完后，控件和下一次修改都从运行时的实际值出发，不接着没存上的值算。
				if (pending.current === 1) {
					intended.current = latest.current;
					setDraft(latest.current);
				}
			} finally {
				if (--pending.current === 0) setSaving(false);
			}
		});
	};
	return (
		<Popover.Root open={open} onOpenChange={next => {
			setOpen(next);
			if (!next) setError(undefined);
		}}>
			<Popover.Trigger asChild>
				<button
					type="button"
					aria-label={`缓存过期前整理：${label}${saving ? '（正在保存）' : ''}`}
					className={clsx('inline-flex h-6 min-w-0 max-w-44 items-center gap-1 rounded-full border px-2 text-xs transition-colors', TONES[tone])}
				>
					<Hourglass size={13} className="shrink-0" />
					{/* 顶部一行窄时（两侧栏占了地方、手机）只显示图标，名字在 aria-label 里。 */}
					<span className="truncate @max-[36rem]:hidden">{label}</span>
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content align="start" sideOffset={6} className="z-50 w-80 rounded-lg border border-line bg-raised p-3 text-[13px] shadow-lg">
					<div className="flex items-center justify-between gap-2">
						<span className="font-medium">
							缓存过期前整理
							{saving && <span role="status" className="ml-2 font-normal text-fg-3">正在保存…</span>}
						</span>
						<Switch checked={draft.enabled} label="缓存过期前整理" onChange={enabled => save({ enabled })} />
					</div>
					<p className="mt-1.5 text-xs leading-5 text-fg-3">
						成员停止运行 {draft.idleMinutes} 分钟（仅有后台任务在跑也照常计时），上下文达到阈值 {draft.tokens / 1000} 千 token，自动整理一次。
					</p>
					<div className="mt-2.5 grid grid-cols-2 gap-2">
						<NumberField label="阈值 M" unit="千 token" value={draft.tokens} scale={1000} min={MIN_IDLE_COMPACTION_TOKENS} max={MAX_IDLE_COMPACTION_TOKENS} onCommit={tokens => save({ tokens })} />
						<NumberField label="空闲时间 K" unit="分钟" value={draft.idleMinutes} scale={1} min={MIN_IDLE_COMPACTION_MINUTES} max={MAX_IDLE_COMPACTION_MINUTES} onCommit={idleMinutes => save({ idleMinutes })} />
					</div>
					<div className="mt-2.5 rounded-md bg-hover px-2 py-1.5 text-xs leading-5 text-fg-2">空闲时间应当设为略小于模型供应商缓存过期时间。</div>
					{error && <div role="alert" className="mt-1.5 text-xs text-danger">保存失败：{error}</div>}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
