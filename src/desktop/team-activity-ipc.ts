import { ipcMain } from 'electron';

import { ACTIVITY_RETENTION_MS } from '../activity-retention.ts';
import { teamActivity } from './team-activity-data.ts';

/** Read only. The view gets everything that is kept, so changing its range needs no second read. */
export function teamActivityIpc(trusted: (event: Electron.IpcMainInvokeEvent) => void): void {
	ipcMain.handle('team:activity', (event) => {
		trusted(event);
		return teamActivity(ACTIVITY_RETENTION_MS);
	});
}
