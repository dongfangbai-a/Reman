import { hashKey, type QueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';
import type { IMemberActivityEvent, IMemberState, RuntimeEvent } from './types.ts';

type MemberUpdate = (IMemberActivityEvent & { endedRunId?: number }) | Extract<RuntimeEvent, { type: 'work.changed' }>;
type States = Map<string, IMemberState>;

/** 活动和工作快照各自完整。整表在途时每个成员每种只留最后一份，按收到的顺序补到响应上。 */
const pending = new WeakMap<QueryClient, { controller: AbortController; updates: Map<string, MemberUpdate> }>();
const statesHash = hashKey(queryKeys.memberStates);

/** 同一份查询在途时，把多个成员的变化合成一次后续刷新，避免补发一批事件就重发一批整表查询。 */
const refreshQueued = new WeakSet<Promise<States>>();
const MAX_MERGE_WAIT_MS = 3000;

export function refreshMemberStates(client: QueryClient, replacePending = false): void {
	const queryKey = queryKeys.memberStates;
	const cache = client.getQueryCache();
	const query = cache.get<States>(statesHash);
	if (!query) return;
	const request = query.promise;
	if (request && query.state.fetchStatus === 'fetching' && !replacePending) {
		if (refreshQueued.has(request)) return;
		refreshQueued.add(request);
		// 只有变更等着补查时才限时，防止旧请求一直挡住审批、重试等详情。
		const timer = setTimeout(() => {
			if (query.promise === request && cache.get(statesHash) === query) refreshMemberStates(client, true);
		}, MAX_MERGE_WAIT_MS);
		const refresh = () => {
			clearTimeout(timer);
			// 若已由重连启动了新查询，或原查询已移除，不再追加。
			if (query.state.fetchStatus === 'idle' && cache.get(statesHash) === query) void client.invalidateQueries({ queryKey });
		};
		void request.then(refresh, refresh);
		return;
	}
	if (replacePending && request) {
		// 没人订阅时 invalidate 不会替换旧请求，不能让它稍后又把缓存标成有效。首查也不能复用。
		pending.get(client)?.controller.abort();
		if (!query.state.data) void client.cancelQueries({ queryKey });
	}
	void client.invalidateQueries({ queryKey });
}

export async function fetchMemberStates({ client }: QueryFunctionContext): Promise<States> {
	// 共享查询沿用原来的行为：切走最后一个视图时也让请求完成，不因卸载回滚已收到的事件。
	const updates = new Map<string, MemberUpdate>();
	const controller = new AbortController();
	pending.get(client)?.controller.abort();
	pending.set(client, { controller, updates });
	try {
		const { states } = await api<{ states: IMemberState[] }>('GET', '/v1/member-states', undefined, {}, controller.signal);
		controller.signal.throwIfAborted();
		const result = new Map(states.map(state => [state.memberId, state]));
		for (const event of updates.values()) {
			const state = result.get(event.memberId);
			if (state) result.set(event.memberId, updated(state, event));
		}
		return result;
	} finally {
		if (pending.get(client)?.updates === updates) pending.delete(client);
	}
}

export function patchMemberState(client: QueryClient, event: MemberUpdate): void {
	const query = client.getQueryCache().get<States>(statesHash);
	const states = query?.state.data;
	const state = states?.get(event.memberId);
	const updates = pending.get(client)?.updates;
	if (updates) {
		const key = `${event.memberId}:${event.type}`;
		// 空活动不带运行编号。补到 HTTP 响应时只能清掉当时正在结束的那一轮。
		if (event.type === 'member.activity' && !event.activity) {
			const last = updates.get(key);
			const endedRunId = last?.type === 'member.activity' ? last.activity?.run.runId ?? last.endedRunId : state?.activity?.run.runId;
			event = { ...event, endedRunId };
		}
		updates.delete(key);
		updates.set(key, event);
	}
	if (!query || !states || !state) return;
	const next = updated(state, event);
	if (next === state) return;
	// 只改 data，一次通知。setQueryData 会把局部事件当作整表查询成功，清掉待刷新的标记和查询错误。
	query.setState({ data: new Map(states).set(event.memberId, next) });
}

function updated(state: IMemberState, event: MemberUpdate): IMemberState {
	if (event.type === 'work.changed') {
		const { work } = event;
		// 重连补发的旧快照不能结束已经从 HTTP 看到的新一轮。
		if (state.activity && state.activity.runStartedAt > work.checkedAt) return state;
		if (!work.run) {
			// pending 和 waiting_tasks 也没有运行。相同停止状态的详情仍以完整查询为准。
			if (state.status === work.status && state.state === work.state && !state.activity) return state;
			if (state.status === work.status) return { ...state, state: work.state, activity: null };
			return { ...withoutIssue(state), state: work.state, status: work.status, activity: null };
		}
		// 暂停的成员也能手动整理。是否有运行看 run，不能照搬工作快照的 paused。
		if (state.activity && state.activity.since > work.checkedAt) return state;
		const status = work.phase === 'waiting_approval' ? 'waiting_approval' : 'running';
		if (state.status === status && state.state === work.state) return state;
		return { ...withoutIssue(state), state: work.state, status, activity: state.state === work.state ? state.activity : null };
	}
	const { activity } = event;
	if (!activity) {
		// 结束事件先于工作快照。若已拿到失败、中断或暂停的详情，不能把它们改成空闲。
		if (event.endedRunId !== undefined && state.activity && state.activity.run.runId > event.endedRunId) return state;
		const active = state.status === 'running' || state.status === 'waiting_approval';
		if (!active && !state.activity) return state;
		return { ...state, status: active ? 'idle' : state.status, activity: null };
	}
	if (state.activity && (state.activity.run.runId > activity.run.runId ||
		state.activity.run.runId === activity.run.runId && state.activity.since > activity.since)) return state;
	const waiting = state.status === 'waiting_approval' && activity.phase === 'tools' && (!state.activity || state.activity.run.runId === activity.run.runId);
	const status = waiting ? 'waiting_approval' : 'running';
	const workState = activity.run.kind === 'optimization' ? 'optimizing' : 'running';
	if (state.status === status && state.state === workState) return { ...state, activity };
	return { ...withoutIssue(state), state: workState, status, activity };
}

function withoutIssue({ issue, retryAfterAt, ...state }: IMemberState): IMemberState {
	const retry = state.retry.canRetry || state.retry.canSchedule ? { ...state.retry, canRetry: false, canSchedule: false } : state.retry;
	return { ...state, error: null, retry };
}
