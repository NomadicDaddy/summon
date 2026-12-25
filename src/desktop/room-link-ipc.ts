import { ipcMain, shell } from 'electron';

import { openRoomFile } from './room-file-open.ts';
import { externalRoomUrl } from './room-links.ts';

export function roomLinkIpc(trusted: (event: Electron.IpcMainInvokeEvent) => void): void {
	ipcMain.handle('team:open-room-url', async (event, value: unknown) => {
		trusted(event);
		await shell.openExternal(externalRoomUrl(value));
	});
	ipcMain.handle('team:open-room-file', async (event, value: unknown) => {
		trusted(event);
		await openRoomFile(value, shell);
	});
}
