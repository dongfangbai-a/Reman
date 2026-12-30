import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { INotificationSettings, INotificationSettingsSnapshot as INotificationSettingsResponse } from '../../../src/notifications/settings.ts';
import { usePreferences } from '../stores.ts';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';
import { readNotificationSettings, updateNotificationSettings } from './notificationSettingsClient.ts';

export type { INotificationSettings } from '../../../src/notifications/settings.ts';

export const DEFAULT_NOTIFICATION_SETTINGS: INotificationSettings = {
	inboxNotifications: true,
	failureNotifications: true,
	messageNotifications: 'off',
	notifyHumans: null,
	stopReminderMemberIds: [],
};

/** 第一次从服务端读通知设置时，把旧版本存在 localStorage 里的偏好迁移过去。 */
async function fetchNotificationSettings(signal?: AbortSignal): Promise<INotificationSettingsResponse> {
	const response = await readNotificationSettings(signal);
	if (response.initialized) return response;
	const legacy = usePreferences.getState();
	const settings: Partial<INotificationSettings> = {
		inboxNotifications: legacy.inboxNotifications,
		failureNotifications: legacy.failureNotifications,
		messageNotifications: legacy.messageNotifications,
		notifyHumans: legacy.notifyHumans ? [...legacy.notifyHumans] : null,
	};
	await api('PUT', '/v1/notification-settings', settings, {}, signal);
	return readNotificationSettings(signal);
}

export function useNotificationSettings() {
	return useQuery({ queryKey: queryKeys.notificationSettings, queryFn: ({ signal }) => fetchNotificationSettings(signal), staleTime: Infinity });
}

export function useUpdateNotificationSettings() {
	const queryClient = useQueryClient();
	return useMutation({ mutationFn: (settings: Partial<INotificationSettings>) => updateNotificationSettings(queryClient, settings) });
}
