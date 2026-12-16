import { ipcMain } from 'electron';

import {
	registrationTextDelegated,
	setRegistrationTextDelegation,
} from '../registration-text-access.ts';

export function registrationTextIpc(trusted: (event: Electron.IpcMainInvokeEvent) => void): void {
	ipcMain.handle(
		'team:registration-text-delegation',
		(event, slug: unknown, enabled: unknown) => {
			trusted(event);
			if (typeof slug !== 'string' || (enabled !== undefined && typeof enabled !== 'boolean'))
				throw new Error('Invalid registration text delegation.');
			return enabled === undefined
				? registrationTextDelegated(slug)
				: setRegistrationTextDelegation(slug, enabled);
		},
	);
}
