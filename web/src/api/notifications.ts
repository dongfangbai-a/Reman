import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePreferences, type MessageNotifications } from '../stores.ts';
import { api } from './client.ts';
import { queryKeys } from './keys.ts';

/** 一个运行时的通知设置；存在运行时数据目录的 notifications.json，网页端和桌面壳共用。 */
export interface INotificationSettings {
	readonly inboxNotifications: boolean;
	readonly failureNotifications: boolean;
	readonly messageNotifications: MessageNotifications;
	/** 要提醒的真人；null 表示默认只提醒第一个真人。 */
	readonly notifyHumans: readonly string[] | null;
}

export interface INotificationSettingsResponse {
	readonly settings: INotificationSettings;
	readonly initialized: boolean;
}

export const DEFAULT_NOTIFICATION_SETTINGS: INotificationSettings = {
	inboxNotifications: true,
	failureNotifications: true,
	messageNotifications: 'off',
	notifyHumans: null,
};

/** 第一次从服务端读通知设置时，把旧版本存在 localStorage 里的偏好迁移过去。 */
async function fetchNotificationSettings(): Promise<INotificationSettingsResponse> {
	const response = await api<INotificationSettingsResponse>('GET', '/v1/notification-settings');
	if (response.initialized) return response;
	const legacy = usePreferences.getState();
	const settings: INotificationSettings = {
		inboxNotifications: legacy.inboxNotifications,
		failureNotifications: legacy.failureNotifications,
		messageNotifications: legacy.messageNotifications,
		notifyHumans: legacy.notifyHumans ? [...legacy.notifyHumans] : null,
	};
	return api<INotificationSettingsResponse>('PUT', '/v1/notification-settings', settings);
}

export function useNotificationSettings() {
	return useQuery({ queryKey: queryKeys.notificationSettings, queryFn: fetchNotificationSettings, staleTime: Infinity });
}

export function useUpdateNotificationSettings() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (settings: INotificationSettings) => api<INotificationSettingsResponse>('PUT', '/v1/notification-settings', settings),
		onSuccess: response => queryClient.setQueryData(queryKeys.notificationSettings, response),
	});
}
