import { ipcMain } from 'electron';

import type { Team } from './team.ts';

import { slugFor } from '../store.ts';
import { checkLaunch } from './launch-check.ts';
import { launchChoiceControl } from './launch-choice-control.ts';

/** Only the operator's own window reaches these; no seat, command line or tool does. */
export function launchChoiceIpc(
	team: Team,
	trusted: (event: Electron.IpcMainInvokeEvent) => void,
): void {
	const control = launchChoiceControl(team, checkLaunch);
	ipcMain.handle('team:launch-choice', (event, name: unknown) => {
		trusted(event);
		if (typeof name !== 'string') throw new Error('Invalid agent.');
		return control.view(slugFor(name));
	});
	ipcMain.handle(
		'team:set-launch-choice',
		(event, name: unknown, launch: unknown, choice: unknown) => {
			trusted(event);
			if (typeof name !== 'string') throw new Error('Invalid agent.');
			if (launch !== null && typeof launch !== 'string') throw new Error('Invalid launch.');
			return control.apply(slugFor(name), launch, choice);
		},
	);
}
