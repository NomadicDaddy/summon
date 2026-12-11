import { app, BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.argv[2];
if (!root) throw new Error('Missing disposable fixture root');
app.setPath('userData', join(root, 'profile'));
void app.whenReady().then(async () => {
	const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
	try {
		await window.loadFile(join(root, 'index.html'));
		await writeFile(join(root, 'ready'), 'provider-filter renderer loaded');
		const result: unknown = await window.webContents.executeJavaScript('window.filterTest');
		console.log(JSON.stringify(result));
		app.exit(0);
	} catch (error) {
		console.error(error);
		app.exit(1);
	}
});
