import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import type { INotificationSettings } from '../../../src/notifications/settings.ts';
import { queryKeys } from './keys.ts';
import { readNotificationSettings, refreshNotificationSettings, setMemberStopReminder, updateNotificationSettings } from './notificationSettingsClient.ts';

const defaults: INotificationSettings = { inboxNotifications: true, failureNotifications: true, messageNotifications: 'off', notifyHumans: null, stopReminderMemberIds: [] };

for (const delayed of ['general', 'member'] as const) {
	test(`延迟到达的${delayed === 'general' ? '通用设置' : '成员提醒'}写入快照不覆盖跨端通知偏好`, async t => {
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
		const queryKey = queryKeys.notificationSettings;
		const initial = { initialized: true, settings: defaults };
		const latest = { initialized: true, settings: { ...defaults, failureNotifications: false, stopReminderMemberIds: ['M_B'] } };
		const delayedResponse = Promise.withResolvers<Response>();
		const writeStarted = Promise.withResolvers<void>();
		let server = initial;
		let oldSnapshot = initial;
		t.mock.method(globalThis, 'fetch', (path: string, options?: RequestInit) => {
			if (options?.method === 'PUT') {
				assert.equal(path, delayed === 'general' ? '/v1/notification-settings' : '/v1/members/M_B/stop-reminder');
				oldSnapshot = { initialized: true, settings: { ...defaults,
					...(delayed === 'general' ? { failureNotifications: false } : { stopReminderMemberIds: ['M_B'] }) } };
				server = oldSnapshot;
				writeStarted.resolve();
				return delayedResponse.promise;
			}
			assert.equal(path, '/v1/notification-settings');
			return Promise.resolve(Response.json(server));
		});
		client.setQueryData(queryKey, initial);
		const observer = new QueryObserver(client, { queryKey, queryFn: ({ signal }) => readNotificationSettings(signal) });
		const unsubscribe = observer.subscribe(() => {});
		t.after(() => { unsubscribe(); client.clear(); });

		const write = delayed === 'general'
			? updateNotificationSettings(client, { failureNotifications: false })
			: setMemberStopReminder(client, 'M_B', true);
		await writeStarted.promise;
		server = latest;
		await refreshNotificationSettings(client); // 另一端写入后已收到事件并重新取值。
		assert.deepEqual(client.getQueryData(queryKey), latest);
		delayedResponse.resolve(Response.json(oldSnapshot));
		await write;
		assert.deepEqual(client.getQueryData(queryKey), latest);
	});
}

test('通知设置尚未查到时收到变化，旧查询迟到也不能覆盖新设置', async t => {
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const queryKey = queryKeys.notificationSettings;
	const latest = { initialized: true, settings: { ...defaults, stopReminderMemberIds: ['M_B'] } };
	const pending = Promise.withResolvers<Response>();
	const signals: AbortSignal[] = [];
	const fetch = t.mock.method(globalThis, 'fetch', (_path: string, options: RequestInit) => {
		signals.push(options.signal!);
		return signals.length === 1 ? pending.promise : Promise.resolve(Response.json(latest));
	});
	const observer = new QueryObserver(client, { queryKey, queryFn: ({ signal }) => readNotificationSettings(signal) });
	const unsubscribe = observer.subscribe(() => {});
	t.after(() => { unsubscribe(); client.clear(); });
	assert.equal(fetch.mock.callCount(), 1);

	await refreshNotificationSettings(client);
	assert.equal(fetch.mock.callCount(), 2);
	assert.equal(signals[0]?.aborted, true);
	pending.resolve(Response.json({ initialized: true, settings: defaults }));
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(client.getQueryData(queryKey), latest);
});
