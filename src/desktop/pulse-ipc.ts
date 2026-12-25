import { ipcMain } from 'electron';

import { readPulse } from './pulse-source.ts';

/** Read only, and asked for only while Pulse is on screen. */
export function pulseIpc(trusted: (event: Electron.IpcMainInvokeEvent) => void): void {
	ipcMain.handle('team:pulse', (event) => {
		trusted(event);
		return readPulse();
	});
}
