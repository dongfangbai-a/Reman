import type { EventHub } from '../common/events.ts';
import type { Runs } from '../runs/runs.ts';
import type { Approvals } from '../tools/approvals.ts';
import type { Tasks } from '../tools/tasks.ts';
import type { IMember, Members } from './members.ts';

/**
 * 判断一个成员「现在在干什么、是不是彻底空闲」。
 *
 * 权威的来源只有运行时自己：它在成员被唤醒、请求模型、执行工具、等审批、跑后台任务、
 * 整理上下文、收到新消息时都知道。这里把这些合成一份快照，给两种人用：
 * - 网页端：显示成员是不是彻底空闲（state 是 quiescent：没在运行、没在整理、没后台任务、没有待处理的内容）；
 * - 等成员停下来的人（基准测试、脚本）：work/wait 长轮询。
 *
 * state 五种，从高到低判断：
 * - running：有回复运行（phase：model 请求模型 / tools 执行工具 / waiting_approval 等待审批）；
 * - optimizing：有整理上下文的运行（手动、跑完自动、缓存过期前整理都算）；
 * - waiting_tasks：没有运行，但有后台任务在跑（任务结束会把成员叫起来）；
 * - pending：没有运行也没有后台任务，但有会唤醒它的内容没处理（暂停中、重启屏障里等）；
 * - quiescent：都没有——彻底空闲。
 *
 * 不算在工作：定时提醒（到点才唤醒）、缓存过期前整理的定时器（到点真起了运行才算）。
 * 也不算外部事件：从收下到投进时间线之前，它和成员还没有关系。
 *
 * quiescent 就是「没有活」本身，不再等静默窗口：不变量是「一个运行结束到下一轮运行开始之间，
 * 外面看不到 quiescent」（见 work.test.ts 里「运行结束、还有要处理的」那几条）。
 * quietMs 只为兼容老的调用：settled 要求进入当前状态之后又过了 quietMs 毫秒（默认 0，就是 quiescent）。
 *
 * version 只在 (state, stopReason) 变了时才加一（phase、后台任务个数、待唤醒内容的变化不算），
 * since 是进入当前 (state, stopReason) 的时间。变了就发 work.changed 事件（带完整快照）。
 */
export type WorkState = 'running' | 'optimizing' | 'waiting_tasks' | 'pending' | 'quiescent';
/** 运行到哪一步：model 请求模型、tools 执行工具、waiting_approval 等待审批、optimizing 整理上下文。不在运行时是 null。 */
export type WorkPhase = 'model' | 'tools' | 'waiting_approval' | 'optimizing';
/** 停着但不是正常做完：paused 已暂停、failed 上次运行出错停止、interrupted 上次运行停在工具结果上（如运行时中断）。运行进行中是 null（暂停中除外）。 */
export type WorkStopReason = 'paused' | 'failed' | 'interrupted';
/** 成员现在处于什么状态。除了 quiescent 还要看它：停下了但上次运行是失败的，不能当成做完了。 */
export type WorkStatus = 'idle' | 'running' | 'paused' | 'failed' | 'interrupted';

export interface IWorkSnapshot {
	readonly memberId: string;
	readonly state: WorkState;
	readonly phase: WorkPhase | null;
	readonly status: WorkStatus;
	/** 彻底空闲，而且进入空闲（或停止）之后已过了 quietMs。默认 quietMs 为 0，就是 quiescent。 */
	readonly settled: boolean;
	readonly busy: boolean;
	/** state 是 quiescent：没有运行（含整理）、没有后台任务、没有待唤醒的内容。 */
	readonly quiescent: boolean;
	/** 有运行在进行（含等待审批、整理上下文）。 */
	readonly run: boolean;
	/** 有会唤醒它的内容还没处理。 */
	readonly pendingWake: boolean;
	readonly runningTasks: number;
	readonly stopReason: WorkStopReason | null;
	/** (state, stopReason) 每变一次加一，用来判断「有没有变化」。只在内存里，运行时重启后重新从 0 起。 */
	readonly version: number;
	/** 距 since 过了多久（checkedAt - since）。 */
	readonly quietMs: number;
	/** 进入当前 (state, stopReason) 的时间。运行时第一次算到这个成员时不知道是什么时候进入的，按成员创建时间算。 */
	readonly since: number;
	readonly checkedAt: number;
}

export interface IWaitOptions {
	/** 进入当前状态之后要再过这么久才算停下来，默认 0 毫秒（就是 quiescent）。 */
	readonly quietMs?: number;
	/** 最长等多久，到了就返回 settled: false，默认 60 秒。 */
	readonly timeoutMs?: number;
	/**
	 * 只等 version 比它大的那次停下：调用前先拿一次空闲的快照、把它的 version 传进来，
	 * 这样已经空闲着的成员不会立刻返回，要等到下一次停下（或者超时，快照里 version 没变说明什么都没发生）。
	 */
	readonly sinceVersion?: number;
}

/** 默认不再等静默窗口：没有活就是 quiescent。 */
export const DEFAULT_QUIET_MS = 0;
/** 默认的等待上限。 */
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000;

interface IWaiter {
	readonly memberId: string;
	readonly quietMs: number;
	readonly sinceVersion: number | undefined;
	readonly deadline: number;
	readonly resolve: (snapshot: IWorkSnapshot) => void;
	readonly reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
}

/** 每个成员上一次的 (state, stopReason)，和 version、since。 */
interface IRecord {
	version: number;
	since: number;
	state: WorkState;
	stopReason: WorkStopReason | null;
}

interface IDerived {
	readonly state: WorkState;
	readonly phase: WorkPhase | null;
	readonly status: WorkStatus;
	readonly run: boolean;
	readonly pendingWake: boolean;
	readonly runningTasks: number;
	readonly stopReason: WorkStopReason | null;
}

interface IComputed {
	readonly memberId: string;
	readonly derived: IDerived;
	readonly record: IRecord;
}

export class Work {
	private readonly records = new Map<string, IRecord>();
	private readonly waiters = new Set<IWaiter>();
	/** 等重算的成员。 */
	private readonly dirty = new Set<string>();
	/** 已经排了一次 microtask 重算。 */
	private microtask = false;
	/** 已经排了一次 setImmediate 重算。 */
	private turn = false;
	private readonly members: Members;
	private readonly runs: Runs;
	private readonly tasks: Tasks;
	private readonly approvals: Approvals;
	private readonly events: EventHub;
	private readonly now: () => number;
	private readonly unsubscribe: () => void;
	/** 关闭了：不再看重算、不再发事件。 */
	private closed = false;

	constructor(members: Members, runs: Runs, tasks: Tasks, approvals: Approvals, events: EventHub, now: () => number = Date.now) {
		this.members = members;
		this.runs = runs;
		this.tasks = tasks;
		this.approvals = approvals;
		this.events = events;
		this.now = now;
		// 只认会影响 state / stopReason 的事件。回调里只记下来，过一下再算（见 schedule）：
		// 事件按订阅顺序同步分发，在回调里马上算会看到「活都干完了、下一轮运行还没起」或者
		// 「run.changed 发了、运行还没从 active 里拿掉」的中间样子。
		// 改设置、成员文件夹同步、定时提醒这些也会发事件，但不影响有没有活，不看。
		// models.changed 会改 contextWindow，进而改 hasPendingWake 的阈值（pending ↔ quiescent 可能翻转），也要看。
		this.unsubscribe = events.subscribe(({ event }) => {
			if (event.type === 'models.changed') {
				for (const memberId of this.records.keys()) this.schedule(memberId);
				return;
			}
			if (event.type === 'run.changed' || event.type === 'task.changed' || event.type === 'member.changed'
				|| event.type === 'timeline.appended' || event.type === 'timeline.updated') {
				this.schedule(event.memberId);
			}
		});
	}

	/** 现在的快照。成员不存在时报 404；运行时已关闭时报错。 */
	snapshot(memberId: string, quietMs: number = DEFAULT_QUIET_MS): IWorkSnapshot {
		if (this.closed) throw new Error('运行时已关闭');
		return this.assemble(this.refresh(memberId), quietMs);
	}

	/**
	 * 等到成员停下来，或者等到超时。
	 * 「停下来」= settled（quiescent，过了 quietMs），或者没在运行且有 stopReason（paused / failed / interrupted，
	 * 不会再自己跑）：后一种不用等 quietMs，也不用等满 timeoutMs。
	 * 给了 sinceVersion 时还要求 version 比它大：已经停下来的成员不会立刻返回，要等到下一次停下。
	 * 超时返回的是那一刻的快照，settled 会是 false（或者 version 还没变）——调用方据此区分。
	 */
	async wait(memberId: string, options: IWaitOptions = {}): Promise<IWorkSnapshot> {
		if (this.closed) throw new Error('运行时已关闭');
		const quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
		const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
		this.members.require(memberId);
		return new Promise<IWorkSnapshot>((resolve, reject) => {
			const waiter: IWaiter = { memberId, quietMs, sinceVersion: options.sinceVersion, deadline: this.now() + timeoutMs, resolve, reject, timer: undefined };
			this.waiters.add(waiter);
			this.checkWaiter(waiter);
		});
	}

	/** 有没有人在等（测试用）。 */
	get waiting(): number {
		return this.waiters.size;
	}

	/** 停止内部的定时器、退订事件（运行时退出时调用，测试里也用）。 */
	close(): void {
		this.closed = true;
		this.unsubscribe();
		for (const waiter of [...this.waiters]) {
			this.dropWaiter(waiter);
			waiter.reject(new Error('运行时已关闭'));
		}
	}

	private schedule(memberId: string): void {
		if (this.closed) return;
		this.dirty.add(memberId);
		// 两个时机都算：
		// - microtask：当前这一下同步分发完就跑，能看见「一下子从头跑到尾」的运行（全程只有微任务，setImmediate 要等它整个跑完才轮到）；
		// - setImmediate：全部 microtask 之后，能看见运行真正的结束（run.changed 是在 execute() 里同步发的，active 要等它的 .then 才删）、
		//   以及「一轮结束→马上下一轮」之后的样子。
		// microtask 那次不清 dirty：setImmediate 那次还要再看一眼（同一次变化，microtask 可能看得太早）。
		if (!this.microtask) {
			this.microtask = true;
			queueMicrotask(() => {
				this.microtask = false;
				for (const id of this.dirty) this.refreshSafely(id);
			});
		}
		if (!this.turn) {
			this.turn = true;
			setImmediate(() => {
				this.turn = false;
				const ids = [...this.dirty];
				this.dirty.clear();
				for (const id of ids) this.refreshSafely(id);
			});
		}
	}

	private refreshSafely(memberId: string): void {
		// 已经排下的 microtask / setImmediate 可能在 close() 之后才轮到：不再算。
		if (this.closed) return;
		try {
			this.refresh(memberId);
		} catch {
			// 成员删掉了：不再记它的状态；等它的人由 checkWaiters 以「成员不存在」拒掉。
			this.records.delete(memberId);
			this.checkWaiters(memberId);
		}
	}

	/** 重新算这个成员的状态；变了就 version 加一、记 since、发 work.changed、看有没有等的人可以回去了。 */
	private refresh(memberId: string): IComputed {
		const member = this.members.require(memberId);
		const derived = this.derive(member);
		let record = this.records.get(memberId);
		if (record === undefined) {
			// 运行时第一次算到这个成员（启动以后没变过）：version 从 0 起；什么时候进入现在这个状态的不知道，
			// since 按成员创建时间算（老 quietMs 的行为：一直空闲着的成员 quietMs 很大）。
			record = { version: 0, since: member.createdAt, state: derived.state, stopReason: derived.stopReason };
			this.records.set(memberId, record);
			return { memberId, derived, record };
		}
		if (record.state !== derived.state || record.stopReason !== derived.stopReason) {
			record.version += 1;
			record.since = this.now();
			record.state = derived.state;
			record.stopReason = derived.stopReason;
			const changed: IComputed = { memberId, derived, record };
			this.events.emit({ type: 'work.changed', memberId, work: this.assemble(changed, DEFAULT_QUIET_MS) });
			this.checkWaiters(memberId);
		}
		return { memberId, derived, record };
	}

	private derive(member: IMember): IDerived {
		const memberId = member.memberId;
		const run = this.runs.isRunning(memberId);
		const pendingWake = member.type === 'ai' && this.runs.hasPendingWake(memberId);
		const runningTasks = this.tasks.list(memberId, { runningOnly: true }).length;
		const stop = this.runs.stopReason(memberId);
		// 运行进行中时 stopReason 是 null（暂停优先）：runs.stopReason() 查的是「最近一次不是 running 的回复运行」，
		// 上次 failed 之后又来了输入、正在重试的那一轮不能还带着 failed，不然消费方（wait、网页圆点）会把正在跑的它当失败。
		const stopReason: WorkStopReason | null = member.paused ? 'paused' : run ? null : stop?.status ?? null;
		const status: WorkStatus = member.paused ? 'paused' : run ? 'running' : stop?.status ?? 'idle';
		let state: WorkState;
		let phase: WorkPhase | null = null;
		if (run) {
			// 不能只看 activity：运行刚开始那一下 activity 还没写进去。
			if (this.runs.activeKind(memberId) === 'optimization') {
				state = 'optimizing';
				phase = 'optimizing';
			} else {
				state = 'running';
				phase = this.approvals.hasPending(memberId) ? 'waiting_approval' : this.runs.activity(memberId)?.phase ?? 'model';
			}
		} else if (runningTasks > 0) {
			state = 'waiting_tasks';
		} else if (pendingWake) {
			state = 'pending';
		} else {
			state = 'quiescent';
		}
		return { state, phase, status, run, pendingWake, runningTasks, stopReason };
	}

	private assemble(computed: IComputed, quietMs: number): IWorkSnapshot {
		const { memberId, derived, record } = computed;
		const checkedAt = this.now();
		const quiet = Math.max(checkedAt - record.since, 0);
		const quiescent = derived.state === 'quiescent';
		return {
			memberId,
			state: derived.state,
			phase: derived.phase,
			status: derived.status,
			settled: quiescent && quiet >= quietMs,
			busy: !quiescent,
			quiescent,
			run: derived.run,
			pendingWake: derived.pendingWake,
			runningTasks: derived.runningTasks,
			stopReason: derived.stopReason,
			version: record.version,
			quietMs: quiet,
			since: record.since,
			checkedAt,
		};
	}

	private checkWaiters(memberId: string): void {
		for (const waiter of [...this.waiters]) {
			if (waiter.memberId === memberId) this.checkWaiter(waiter);
		}
	}

	private checkWaiter(waiter: IWaiter): void {
		let work: IWorkSnapshot;
		try {
			work = this.snapshot(waiter.memberId, waiter.quietMs);
		} catch (error) {
			this.dropWaiter(waiter);
			waiter.reject(error);
			return;
		}
		// snapshot() 里发 work.changed 时订阅者可能已经把运行时关了、把这个等的人拒掉；不在等的人里就别再排定时器了。
		if (!this.waiters.has(waiter)) return;
		const stopped = work.stopReason !== null && !work.run;
		// !work.run：暂停中手动压缩那种运行还在跑，要等它结束，不能当「停下来了」。
		const arrived = (work.settled || stopped) && (waiter.sinceVersion === undefined || work.version > waiter.sinceVersion);
		if (arrived || this.now() >= waiter.deadline) {
			this.dropWaiter(waiter);
			waiter.resolve(work);
			return;
		}
		this.armWaiter(waiter, work);
	}

	private armWaiter(waiter: IWaiter, work: IWorkSnapshot): void {
		if (waiter.timer !== undefined) clearTimeout(waiter.timer);
		// 只有「已经空闲、还要再等 quietMs」才需要到点再看一眼；其余的等状态变了（refresh 里 checkWaiters）或者到 deadline。
		const at = work.quiescent && work.quietMs < waiter.quietMs ? Math.min(waiter.deadline, work.since + waiter.quietMs) : waiter.deadline;
		waiter.timer = setTimeout(() => {
			waiter.timer = undefined;
			this.checkWaiter(waiter);
		}, Math.max(0, at - this.now()));
		waiter.timer.unref?.();
	}

	private dropWaiter(waiter: IWaiter): void {
		if (waiter.timer !== undefined) clearTimeout(waiter.timer);
		waiter.timer = undefined;
		this.waiters.delete(waiter);
	}
}
