import { BackLink } from '../ui/BackLink.tsx';
import { RequestDebugSettings } from './RequestDebugSettings.tsx';
import { SettingsPage } from './SettingsPage.tsx';

export function DeveloperSettings() {
	return (
		<SettingsPage>
			<BackLink to="/settings" label="设置" />
			<h1 className="text-xl font-semibold">开发调试</h1>
			<RequestDebugSettings />
		</SettingsPage>
	);
}
