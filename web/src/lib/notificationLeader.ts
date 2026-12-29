export interface IServerNotification {
	readonly id: number;
	readonly kind: 'approval' | 'takeover' | 'message' | 'failure' | 'member_stop';
	readonly title: string;
	readonly body: string;
	readonly tag: string;
	readonly path?: string;
	readonly openOverview?: boolean;
	readonly openTerminalId?: string;
}

export function isLoopbackHost(hostname: string): boolean {
	const name = hostname.trim().toLowerCase();
	return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === '::1';
}

export function shouldShowBrowserNotification(input: {
	readonly supported: boolean;
	readonly permission: string;
	readonly foreground: boolean;
	readonly loopback: boolean;
	readonly desktop: number;
}): boolean {
	if (!input.supported || input.permission !== 'granted' || input.foreground) return false;
	if (input.loopback && input.desktop > 0) return false;
	return true;
}

export interface IChannel {
	postMessage(message: unknown): void;
	addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
	removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
	close(): void;
}

export interface ILockManager {
	request(name: string, options: { readonly steal?: boolean; readonly signal?: AbortSignal }, callback: () => Promise<void>): Promise<void>;
}

export interface IEventSourceLike {
	addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
	close(): void;
}

export interface INotificationLeaderDeps {
	readonly tabId?: string;
	readonly createChannel: () => IChannel | undefined;
	readonly locks: ILockManager | undefined;
	readonly createEventSource: (url: string) => IEventSourceLike;
	readonly streamUrl: (after: string | undefined) => string;
	readonly isSupported: () => boolean;
	readonly getPermission: () => string;
	readonly isVisible: () => boolean;
	readonly hasFocus: () => boolean;
	readonly pageInForeground: () => boolean;
	readonly isLoopback: () => boolean;
	readonly showNotification: (notification: IServerNotification) => void;
	readonly now?: () => number;
	readonly schedule?: (callback: () => void, ms: number) => () => void;
	readonly probeMs?: number;
	readonly stealMs?: number;
}

interface Latest {
	readonly tabId: string;
	readonly ts: number;
}

interface Probe {
	readonly nonce: string;
	readonly gen: number;
	readonly cancel: () => void;
}

const LOCK_NAME = 'reman-notifications';

export class NotificationLeader {
	private readonly deps: INotificationLeaderDeps & { readonly tabId: string; readonly now: () => number; readonly schedule: (callback: () => void, ms: number) => () => void; readonly probeMs: number; readonly stealMs: number };
	private readonly tabId: string;
	private active = false;
	private channel: IChannel | undefined;
	private visible = false;
	private coordinated = false;
	private leader = false;
	private leaderTabId: string | undefined;
	private latest: Latest | undefined;
	private cursor: string | undefined;
	private desktopCount = 0;
	private stream: IEventSourceLike | undefined;
	private lastPermission = 'default';
	private requestInFlight = false;
	private lockGen = 0;
	private holdRelease: (() => void) | undefined;
	private queuedAbort: AbortController | undefined;
	private probe: Probe | undefined;
	private stealTimer: (() => void) | undefined;
	private nonceCounter = 0;
	private ts = 0;

	constructor(deps: INotificationLeaderDeps) {
		const tabId = deps.tabId ?? `tab-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
		this.deps = {
			...deps,
			tabId,
			now: deps.now ?? (() => Date.now()),
			schedule: deps.schedule ?? ((callback, ms) => {
				const timer = setTimeout(callback, ms);
				return () => clearTimeout(timer);
			}),
			probeMs: deps.probeMs ?? 80,
			stealMs: deps.stealMs ?? 500,
		};
		this.tabId = tabId;
	}

	get state(): { readonly tabId: string; readonly leader: boolean; readonly cursor: string | undefined; readonly desktop: number; readonly connected: boolean } {
		return { tabId: this.tabId, leader: this.leader, cursor: this.cursor, desktop: this.desktopCount, connected: this.stream !== undefined };
	}

	start(): void {
		if (this.active) return;
		this.active = true;
		this.leader = false;
		this.leaderTabId = undefined;
		this.latest = undefined;
		this.cursor = undefined;
		this.desktopCount = 0;
		this.lastPermission = this.deps.getPermission();
		this.visible = this.deps.isVisible();
		const channel = this.deps.createChannel();
		const locks = this.deps.locks;
		if (!channel || !locks) {
			channel?.close();
			this.coordinated = false;
			this.leader = true;
			this.leaderTabId = this.tabId;
			this.syncStream();
			return;
		}
		this.coordinated = true;
		this.channel = channel;
		this.channel.addEventListener('message', this.onMessage);
		this.post({ type: 'hello', tabId: this.tabId });
		if (this.visible) {
			if (this.deps.hasFocus()) this.claimFocus();
			else this.ensureQueued();
		} else if (this.deps.hasFocus()) {
			this.claimFocus();
		}
	}

	stop(): void {
		if (!this.active) return;
		this.active = false;
		this.post({ type: 'bye', tabId: this.tabId });
		this.cancelTimers();
		this.closeStream();
		const release = this.holdRelease;
		this.holdRelease = undefined;
		this.queuedAbort?.abort();
		this.queuedAbort = undefined;
		this.requestInFlight = false;
		this.lockGen++;
		release?.();
		if (this.channel) {
			this.channel.removeEventListener('message', this.onMessage);
			this.channel.close();
			this.channel = undefined;
		}
		this.leader = false;
		this.coordinated = false;
		this.leaderTabId = undefined;
		this.latest = undefined;
	}

	unload(): void {
		this.stop();
	}

	notifyFocus(): void {
		if (!this.active) return;
		this.checkPermission(true);
		this.claimFocus();
	}

	notifyPermissionChanged(): void {
		if (!this.active) return;
		this.checkPermission(true);
	}

	setVisible(visible: boolean): void {
		if (!this.active || visible === this.visible) return;
		this.visible = visible;
		if (visible) {
			this.checkPermission(true);
			if (!this.leader) this.ensureQueued();
		}
	}

	private readonly onMessage = (event: { readonly data: unknown }): void => {
		const data = event.data;
		if (typeof data !== 'object' || data === null) return;
		const message = data as Record<string, unknown>;
		const tabId = message['tabId'];
		if (tabId === this.tabId) return;
		switch (message['type']) {
			case 'hello':
				if (this.leader && typeof tabId === 'string') {
					this.post({ type: 'state', tabId: this.tabId, to: tabId, leader: this.tabId, latest: this.latest ?? null, cursor: this.cursor ?? null });
				}
				break;
			case 'bye':
				if (typeof tabId !== 'string') break;
				if (this.latest?.tabId === tabId) this.latest = undefined;
				if (this.leaderTabId === tabId) this.leaderTabId = undefined;
				break;
			case 'focus':
				if (typeof tabId !== 'string' || typeof message['ts'] !== 'number') break;
				if (this.acceptNewer({ tabId, ts: message['ts'] })) {
					this.cancelSteal();
					this.yieldIfNeeded();
				}
				break;
			case 'leader':
				if (typeof tabId !== 'string' || typeof message['ts'] !== 'number') break;
				if (this.acceptNewer({ tabId, ts: message['ts'] })) {
					this.leaderTabId = tabId;
					this.yieldIfNeeded();
				}
				break;
			case 'probe':
				if (message['target'] === this.tabId && typeof message['from'] === 'string' && typeof message['nonce'] === 'string') {
					if (this.visible && !this.leader) this.ensureQueued();
					this.post({ type: 'probe-ack', tabId: this.tabId, target: message['from'], nonce: message['nonce'], queued: this.visible && (this.requestInFlight || this.leader) });
				}
				break;
			case 'probe-ack':
				if (message['target'] !== this.tabId || typeof message['nonce'] !== 'string') break;
				this.handleProbeAck(message['nonce'], message['queued'] === true);
				break;
			case 'cursor':
				if ((this.leaderTabId === undefined || tabId === this.leaderTabId) && typeof message['value'] === 'string') this.cursor = message['value'];
				break;
			case 'state':
				if (message['to'] !== this.tabId) break;
				if (typeof message['cursor'] === 'string') this.cursor = message['cursor'];
				if (typeof message['leader'] === 'string') this.leaderTabId = message['leader'];
				if (isLatest(message['latest']) && (!this.latest || message['latest'].ts > this.latest.ts)) this.latest = message['latest'];
				break;
			case 'permission':
				this.checkPermission(false);
				break;
			default:
				break;
		}
	};

	private post(message: Record<string, unknown>): void {
		try {
			this.channel?.postMessage(message);
		} catch {
			// Channel closed; ignore.
		}
	}

	private nextTs(): number {
		const ts = Math.max(this.deps.now(), (this.latest?.ts ?? 0) + 1, this.ts + 1);
		this.ts = ts;
		return ts;
	}

	private acceptNewer(candidate: Latest): boolean {
		if (!Number.isFinite(candidate.ts)) return false;
		if (this.latest && (candidate.ts < this.latest.ts || (candidate.ts === this.latest.ts && candidate.tabId <= this.latest.tabId))) return false;
		this.latest = candidate;
		return true;
	}

	private claimFocus(): void {
		const ts = this.nextTs();
		this.latest = { tabId: this.tabId, ts };
		this.post({ type: 'focus', tabId: this.tabId, ts });
		this.cancelSteal();
		if (!this.coordinated || this.leader) return;
		this.ensureQueued();
		if (this.leader) return;
		this.stealTimer = this.deps.schedule(() => {
			this.stealTimer = undefined;
			if (this.active && this.coordinated && !this.leader) this.stealLeadership();
		}, this.deps.stealMs);
	}

	private yieldIfNeeded(): void {
		if (this.leader && this.latest && this.latest.tabId !== this.tabId) {
			this.stepDown();
		} else if (!this.leader && this.holdRelease && this.probe) {
			this.cancelProbe();
			this.holdRelease();
		}
	}

	private ensureQueued(): void {
		if (!this.active || !this.coordinated || this.leader || this.requestInFlight || !this.visible) return;
		this.startLockRequest(false);
	}

	private startLockRequest(steal: boolean): void {
		const locks = this.deps.locks;
		if (!locks || !this.active || this.leader) return;
		if (steal) {
			this.queuedAbort?.abort();
			const held = this.holdRelease;
			this.holdRelease = undefined;
			held?.();
		} else if (this.requestInFlight) {
			return;
		}
		const gen = ++this.lockGen;
		const abort = new AbortController();
		this.requestInFlight = true;
		this.queuedAbort = abort;
		const options = steal ? { steal: true } : { signal: abort.signal };
		void locks.request(LOCK_NAME, options, () => new Promise<void>(resolve => {
			if (!this.active || gen !== this.lockGen) {
				resolve();
			return;
			}
			this.holdRelease = () => {
				this.holdRelease = undefined;
				resolve();
			};
			this.onLockGranted(gen);
		})).catch(() => undefined).finally(() => {
			if (gen !== this.lockGen) return;
			this.requestInFlight = false;
			if (this.queuedAbort === abort) this.queuedAbort = undefined;
			this.holdRelease = undefined;
			if (this.active && !this.leader && this.visible) this.ensureQueued();
		});
	}

	private onLockGranted(gen: number): void {
		if (!this.active || this.leader || gen !== this.lockGen) {
			this.holdRelease?.();
			return;
		}
		const latest = this.latest;
		if (latest && latest.tabId !== this.tabId) {
			const nonce = `${this.tabId}-${++this.nonceCounter}`;
			const cancel = this.deps.schedule(() => {
				if (this.probe?.nonce !== nonce) return;
				this.probe = undefined;
				this.becomeLeaderFromLock(gen);
			}, this.deps.probeMs);
			this.probe = { nonce, gen, cancel };
			this.post({ type: 'probe', from: this.tabId, target: latest.tabId, nonce });
			return;
		}
		this.becomeLeaderFromLock(gen);
	}

	private handleProbeAck(nonce: string, queued: boolean): void {
		if (!this.probe || this.probe.nonce !== nonce) return;
		const { gen } = this.probe;
		this.cancelProbe();
		if (queued) {
			this.holdRelease?.();
			return;
		}
		this.becomeLeaderFromLock(gen);
	}

	private becomeLeaderFromLock(gen: number): void {
		if (!this.active || this.leader || gen !== this.lockGen) return;
		this.leader = true;
		this.leaderTabId = this.tabId;
		this.cancelSteal();
		const ts = this.nextTs();
		this.latest = { tabId: this.tabId, ts };
		this.post({ type: 'leader', tabId: this.tabId, ts });
		this.syncStream();
	}

	private stepDown(): void {
		if (!this.leader) return;
		if (this.cursor) this.post({ type: 'cursor', tabId: this.tabId, value: this.cursor });
		this.leader = false;
		this.cancelSteal();
		this.cancelProbe();
		this.closeStream();
		const release = this.holdRelease;
		this.holdRelease = undefined;
		release?.();
	}

	private stealLeadership(): void {
		if (!this.active || !this.coordinated || this.leader) return;
		if (this.latest && this.latest.tabId !== this.tabId) return;
		this.startLockRequest(true);
	}

	private cancelProbe(): void {
		if (!this.probe) return;
		this.probe.cancel();
		this.probe = undefined;
	}

	private cancelSteal(): void {
		this.stealTimer?.();
		this.stealTimer = undefined;
	}

	private cancelTimers(): void {
		this.cancelSteal();
		this.cancelProbe();
	}

	private checkPermission(broadcast: boolean): void {
		const permission = this.deps.getPermission();
		if (permission === this.lastPermission) return;
		this.lastPermission = permission;
		if (broadcast) this.post({ type: 'permission', tabId: this.tabId });
		this.syncStream();
	}

	private syncStream(): void {
		if (!this.active || !this.leader) {
			this.closeStream();
			return;
		}
		const allowed = this.deps.isSupported() && this.deps.getPermission() === 'granted';
		if (!allowed) {
			this.closeStream();
			return;
		}
		if (this.stream) return;
		try {
			const source = this.deps.createEventSource(this.deps.streamUrl(this.cursor));
			source.addEventListener('notification', event => this.onNotification(event));
			source.addEventListener('presence', event => this.onPresence(event));
			this.stream = source;
		} catch {
			this.stream = undefined;
		}
	}

	private closeStream(): void {
		if (!this.stream) return;
		try {
			this.stream.close();
		} catch {
			// Already closed.
		}
		this.stream = undefined;
	}

	private onNotification(event: MessageEvent<string>): void {
		if (!this.active || !this.leader) return;
		if (event.lastEventId) {
			this.cursor = event.lastEventId;
			this.post({ type: 'cursor', tabId: this.tabId, value: event.lastEventId });
		}
		let notification: IServerNotification;
		try {
			notification = JSON.parse(event.data) as IServerNotification;
		} catch {
			return;
		}
		if (typeof notification !== 'object' || notification === null || typeof notification.title !== 'string' || typeof notification.body !== 'string') return;
		if (!shouldShowBrowserNotification({
			supported: this.deps.isSupported(),
			permission: this.deps.getPermission(),
			foreground: this.deps.pageInForeground(),
			loopback: this.deps.isLoopback(),
			desktop: this.desktopCount,
		})) return;
		try {
			this.deps.showNotification(notification);
		} catch {
			// Browser refused to create the Notification; skip it.
		}
	}

	private onPresence(event: MessageEvent<string>): void {
		if (!this.active || !this.leader) return;
		let data: unknown;
		try {
			data = JSON.parse(event.data);
		} catch {
			return;
		}
		if (typeof data !== 'object' || data === null) return;
		const desktop = (data as Record<string, unknown>)['desktop'];
		if (typeof desktop === 'number' && Number.isFinite(desktop) && desktop >= 0) this.desktopCount = desktop;
	}
}

function isLatest(value: unknown): value is Latest {
	if (typeof value !== 'object' || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record['tabId'] === 'string' && typeof record['ts'] === 'number' && Number.isFinite(record['ts']);
}

