import type { QueryClient } from '@tanstack/react-query';
import type { INotificationSettings, INotificationSettingsSnapshot } from '../../../src/notifications/settings.ts';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';

export function readNotificationSettings(signal?: AbortSignal): Promise<INotificationSettingsSnapshot> {
	return api('GET', '/v1/notification-settings', undefined, {}, signal);
}

export async function refreshNotificationSettings(queryClient: QueryClient): Promise<void> {
	const queryKey = queryKeys.notificationSettings;
	await queryClient.cancelQueries({ queryKey });
	await queryClient.invalidateQueries({ queryKey });
}

/** PUT 返回的是写入当时的快照，不一定比其他客户端已触发的查询更新。 */
async function saveNotificationSettings(queryClient: QueryClient, path: string, change: Partial<INotificationSettings> | { enabled: boolean }): Promise<void> {
	await api('PUT', path, change);
	await refreshNotificationSettings(queryClient);
}

export function updateNotificationSettings(queryClient: QueryClient, settings: Partial<INotificationSettings>): Promise<void> {
	return saveNotificationSettings(queryClient, '/v1/notification-settings', settings);
}

export function setMemberStopReminder(queryClient: QueryClient, memberId: string, enabled: boolean): Promise<void> {
	return saveNotificationSettings(queryClient, `/v1/members/${encodeURIComponent(memberId)}/stop-reminder`, { enabled });
}
