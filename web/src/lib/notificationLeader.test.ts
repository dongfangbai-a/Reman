import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import {
	isLoopbackHost,
	NotificationLeader,
	shouldShowBrowserNotification,
	type IChannel,
	type IEventSourceLike,
	type ILockManager,
	type IServerNotification,
} from './notificationLeader.ts';

class FakeEventSource implements IEventSourceLike {
	readonly listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
	closed = false;
	readonly url: string;
	constructor(url: string) {
		this.url = url;
	}
	addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}
	close(): void {
		this.closed = true;
	}
	emit(type: string, data: string, lastEventId = ''): void {
		if (this.closed) return;
		const event = { data, lastEventId } as MessageEvent<string>;
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

class FakeChannelHub {
	private readonly endpoints = new Set<FakeChannel>();
	connect(): IChannel {
		const channel = new FakeChannel(this);
		this.endpoints.add(channel);
		return channel;
	}
	deliver(sender: FakeChannel, message: unknown): void {
		for (const endpoint of [...this.endpoints]) {
			if (endpoint === sender) continue;
			queueMicrotask(() => endpoint.receive(message));
		}
	}
	remove(channel: FakeChannel): void {
		this.endpoints.delete(channel);
	}
}

class FakeChannel implements IChannel {
	private readonly listeners = new Set<(event: { readonly data: unknown }) => void>();
	private closed = false;
	private readonly hub: FakeChannelHub;
	constructor(hub: FakeChannelHub) {
		this.hub = hub;
	}
	postMessage(message: unknown): void {
		if (!this.closed) this.hub.deliver(this, message);
	}
	addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void {
		if (type === 'message') this.listeners.add(listener);
	}
	removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void {
		if (type === 'message') this.listeners.delete(listener);
	}
	close(): void {
		this.closed = true;
		this.hub.remove(this);
	}
	receive(data: unknown): void {
		if (this.closed) return;
		for (const listener of [...this.listeners]) listener({ data });
	}
}

interface LockEntry {
	readonly callback: () => Promise<void>;
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
	aborted: boolean;
}

class FakeLocks implements ILockManager {
	private current: LockEntry | undefined;
	private queue: LockEntry[] = [];

	request(_name: string, options: { readonly steal?: boolean; readonly signal?: AbortSignal }, callback: () => Promise<void>): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const entry: LockEntry = { callback, resolve, reject, aborted: false };
			if (options.signal) {
				if (options.signal.aborted) {
					reject(new Error('aborted'));
					return;
				}
				options.signal.addEventListener('abort', () => {
					entry.aborted = true;
					if (this.current !== entry) {
						this.queue = this.queue.filter(item => item !== entry);
						reject(new Error('aborted'));
					}
				}, { once: true });
			}
			if (options.steal) {
				this.current = undefined;
				for (const queued of this.queue) queued.reject(new Error('preempted'));
				this.queue = [];
				this.queue.unshift(entry);
			} else {
				this.queue.push(entry);
			}
			this.pump();
		});
	}

	private pump(): void {
		if (this.current || this.queue.length === 0) return;
		const entry = this.queue.shift()!;
		if (entry.aborted) {
			entry.reject(new Error('aborted'));
			this.pump();
			return;
		}
		this.current = entry;
		let result: Promise<void>;
		try {
			result = Promise.resolve(entry.callback());
		} catch (error) {
			result = Promise.reject(error);
		}
		result.then(() => entry.resolve(), error => entry.reject(error)).finally(() => {
			if (this.current === entry) {
				this.current = undefined;
				this.pump();
			}
		});
	}
}

interface TabOptions {
	readonly visible?: boolean;
	readonly focused?: boolean;
	readonly foreground?: boolean;
	readonly permission?: string;
	readonly loopback?: boolean;
}

function makeTab(id: string, hub: FakeChannelHub | undefined, locks: ILockManager | undefined, options: TabOptions = {}) {
	const streams: FakeEventSource[] = [];
	const shown: IServerNotification[] = [];
	let permission = options.permission ?? 'granted';
	let visible = options.visible ?? true;
	let focused = options.focused ?? false;
	let foreground = options.foreground ?? false;
	const leader = new NotificationLeader({
		tabId: id,
		createChannel: () => hub?.connect(),
		locks,
		createEventSource: url => {
			const source = new FakeEventSource(url);
			streams.push(source);
			return source;
		},
		streamUrl: after => `/stream?after=${after ?? 'latest'}`,
		isSupported: () => true,
		getPermission: () => permission,
		isVisible: () => visible,
		hasFocus: () => focused,
		pageInForeground: () => foreground,
		isLoopback: () => options.loopback ?? true,
		showNotification: notification => shown.push(notification),
		probeMs: 20,
		stealMs: 80,
	});
	return {
		leader,
		streams,
		shown,
		setPermission: (value: string) => { permission = value; },
		setVisible: (value: boolean) => { visible = value; leader.setVisible(value); },
		setFocused: (value: boolean) => { focused = value; },
		setForeground: (value: boolean) => { foreground = value; },
	};
}

function notification(id: number, body = `body-${id}`): string {
	return JSON.stringify({ id, kind: 'message', title: `title-${id}`, body, tag: `tag-${id}` });
}

test('通知回环判断和是否弹出规则', () => {
	assert.equal(isLoopbackHost('localhost'), true);
	assert.equal(isLoopbackHost('127.0.0.1'), true);
	assert.equal(isLoopbackHost('[::1]'), true);
	assert.equal(isLoopbackHost('::1'), true);
	assert.equal(isLoopbackHost('192.168.1.2'), false);
	assert.equal(isLoopbackHost('evil.localhost'), false);
	const base = { supported: true, permission: 'granted', foreground: false, loopback: true, desktop: 0 };
	assert.equal(shouldShowBrowserNotification(base), true);
	assert.equal(shouldShowBrowserNotification({ ...base, supported: false }), false);
	assert.equal(shouldShowBrowserNotification({ ...base, permission: 'denied' }), false);
	assert.equal(shouldShowBrowserNotification({ ...base, foreground: true }), false);
	assert.equal(shouldShowBrowserNotification({ ...base, desktop: 1 }), false);
	assert.equal(shouldShowBrowserNotification({ ...base, loopback: false, desktop: 1 }), true);
	const explicit = { ...base, foreground: true, showInForeground: true };
	assert.equal(shouldShowBrowserNotification(explicit), true);
	assert.equal(shouldShowBrowserNotification({ ...explicit, showInForeground: false }), false);
	assert.equal(shouldShowBrowserNotification({ ...explicit, supported: false }), false);
	assert.equal(shouldShowBrowserNotification({ ...explicit, permission: 'denied' }), false);
	assert.equal(shouldShowBrowserNotification({ ...explicit, desktop: 1 }), false);
	assert.equal(shouldShowBrowserNotification({ ...explicit, desktop: 1, loopback: false }), true);
});

test('前台只放行明确订阅的停止或合并出错通知；本机桌面壳和权限仍优先', () => {
	const tab = makeTab('focused', undefined, undefined, { focused: true, foreground: true });
	tab.leader.start();
	const stream = tab.streams[0]!;
	let id = 0;
	const emit = (kind: IServerNotification['kind'], showInForeground?: unknown) => {
		stream.emit('notification', JSON.stringify({ id: ++id, kind, title: '成员', body: '内容', tag: kind, showInForeground }), `epoch:${id}`);
	};
	for (const kind of ['approval', 'takeover', 'message', 'failure'] as const) emit(kind);
	emit('failure', 'true');
	assert.equal(tab.shown.length, 0);
	emit('member_stop', true);
	emit('failure', true);
	assert.deepEqual(tab.shown.map(n => n.kind), ['member_stop', 'failure']);
	stream.emit('presence', JSON.stringify({ desktop: 1 }));
	emit('member_stop', true);
	stream.emit('presence', JSON.stringify({ desktop: 0 }));
	tab.setPermission('denied');
	emit('failure', true);
	assert.equal(tab.shown.length, 2);
	assert.equal(tab.leader.state.cursor, `epoch:${id}`);
	tab.setPermission('granted');
	tab.setForeground(false);
	emit('member_stop', true);
	emit('failure');
	assert.equal(tab.shown.length, 4);
	tab.leader.stop();
});

test('多标签：只有一个 leader 持流，聚焦转移、cursor 交接、关闭后接管', async () => {
	const hub = new FakeChannelHub();
	const locks = new FakeLocks();
	const a = makeTab('A', hub, locks, { focused: true, foreground: true });
	const b = makeTab('B', hub, locks, { focused: false, foreground: false });
	a.leader.start();
	await delay(20);
	assert.equal(a.leader.state.leader, true);
	assert.equal(a.streams.length, 1);
	assert.equal(a.streams[0]!.url, '/stream?after=latest');

	b.leader.start();
	await delay(20);
	assert.equal(b.leader.state.leader, false);
	assert.equal(b.streams.length, 0);

	a.streams[0]!.emit('notification', notification(1), 'epoch:1');
	await delay(10);
	assert.equal(a.shown.length, 0);
	assert.equal(a.leader.state.cursor, 'epoch:1');
	assert.equal(b.leader.state.cursor, 'epoch:1');

	b.setFocused(true);
	b.setForeground(true);
	b.leader.notifyFocus();
	await delay(40);
	assert.equal(a.leader.state.leader, false);
	assert.equal(a.streams[0]!.closed, true);
	assert.equal(b.leader.state.leader, true);
	assert.equal(b.streams.length, 1);
	assert.equal(b.streams[0]!.url, '/stream?after=epoch:1');

	b.setForeground(false);
	b.streams[0]!.emit('notification', notification(2), 'epoch:2');
	await delay(10);
	assert.equal(b.shown.length, 1);
	assert.equal(a.shown.length, 0);
	assert.equal(a.leader.state.cursor, 'epoch:2');

	b.leader.unload();
	await delay(40);
	assert.equal(a.leader.state.leader, true);
	assert.equal(a.streams.length, 2);
	assert.equal(a.streams[1]!.url, '/stream?after=epoch:2');
	a.leader.stop();
	b.leader.stop();
});

test('多标签：排在前面的非最近标签拿到锁会探测 MRU 并让位；后台标签聚焦才参与', async () => {
	const hub = new FakeChannelHub();
	const locks = new FakeLocks();
	const a = makeTab('A', hub, locks, { focused: true, foreground: true });
	const c = makeTab('C', hub, locks, { focused: false, foreground: false });
	const b = makeTab('B', hub, locks, { visible: false, focused: false, foreground: false });
	a.leader.start();
	await delay(20);
	c.leader.start();
	await delay(10);
	b.leader.start();
	await delay(20);
	assert.equal(b.leader.state.leader, false);
	assert.equal(b.streams.length, 0);
	b.setVisible(true);
	b.setFocused(true);
	b.leader.notifyFocus();
	await delay(80);
	assert.equal(a.leader.state.leader, false);
	assert.equal(c.leader.state.leader, false);
	assert.equal(c.streams.length, 0);
	assert.equal(b.leader.state.leader, true);
	assert.equal(b.streams.length, 1);
	a.leader.stop();
	b.leader.stop();
	c.leader.stop();
});

test('浏览器权限与 presence：未授权不连流，本机有桌面壳连接时不重复弹', async () => {
	const hub = new FakeChannelHub();
	const locks = new FakeLocks();
	const tab = makeTab('A', hub, locks, { focused: true, permission: 'default', loopback: true });
	tab.leader.start();
	await delay(20);
	assert.equal(tab.leader.state.leader, true);
	assert.equal(tab.streams.length, 0);

	tab.setPermission('granted');
	tab.leader.notifyPermissionChanged();
	assert.equal(tab.streams.length, 1);
	tab.streams[0]!.emit('presence', JSON.stringify({ desktop: 1 }));
	tab.streams[0]!.emit('notification', notification(1), 'epoch:1');
	assert.equal(tab.shown.length, 0);
	tab.streams[0]!.emit('presence', JSON.stringify({ desktop: 0 }));
	tab.streams[0]!.emit('notification', notification(2), 'epoch:2');
	assert.equal(tab.shown.length, 1);
	tab.setForeground(true);
	tab.streams[0]!.emit('notification', notification(3), 'epoch:3');
	assert.equal(tab.shown.length, 1);
	tab.leader.stop();
});

test('没有 BroadcastChannel / Web Locks 时退回单标签独立', () => {
	const tab = makeTab('solo', undefined, undefined, { foreground: false });
	tab.leader.start();
	assert.equal(tab.leader.state.leader, true);
	assert.equal(tab.streams.length, 1);
	assert.equal(tab.streams[0]!.url, '/stream?after=latest');
	tab.streams[0]!.emit('notification', notification(1), 'epoch:1');
	assert.equal(tab.shown.length, 1);
	tab.leader.stop();
});
