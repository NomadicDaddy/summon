import { app, BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [root, evidence] = process.argv.slice(2);
if (!root) throw new Error('Fixture root required.');
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(window: BrowserWindow, condition: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if ((await window.webContents.executeJavaScript(condition)) as unknown) return;
		await delay(50);
	}
	throw new Error(`Room file-links fixture did not reach: ${condition}`);
}

/** A real mouse click at the centre of the link whose text is `label`, after scrolling it in. */
async function clickLink(window: BrowserWindow, label: string): Promise<void> {
	const point = (await window.webContents.executeJavaScript(`(() => {
		const link = [...document.querySelectorAll('#room-messages a')]
			.find((a) => a.textContent === ${JSON.stringify(label)});
		if (!link) return null;
		link.scrollIntoView({ block: 'center' });
		const box = link.getBoundingClientRect();
		return { x: Math.round(box.left + Math.min(12, box.width / 2)), y: Math.round(box.top + box.height / 2) };
	})()`)) as { x: number; y: number } | null;
	if (!point) throw new Error(`No Room link reads ${label}.`);
	window.webContents.sendInputEvent({ type: 'mouseMove', ...point });
	window.webContents.sendInputEvent({
		type: 'mouseDown',
		button: 'left',
		clickCount: 1,
		...point,
	});
	window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
	await delay(100);
}

void app.whenReady().then(async () => {
	const window = new BrowserWindow({
		show: false,
		useContentSize: true,
		width: 1440,
		height: 900,
		webPreferences: { offscreen: true, sandbox: true },
	});
	try {
		await window.loadFile(join(root, 'index.html'));
		await writeFile(join(root, 'ready'), 'room renderer loaded');
		await until(window, "document.title === 'ROOM_FILE_LINKS_READY'");
		await window.webContents.executeJavaScript(
			"document.getElementById('room-toggle').click()",
		);
		await until(
			window,
			'document.querySelectorAll(\'#room-messages a[title="Open, or show in its folder"]\').length === 3',
		);
		const rendered = (await window.webContents.executeJavaScript(`({
			links: [...document.querySelectorAll('#room-messages article a')]
				.map((a) => ({ text: a.textContent, title: a.title })),
			errorHidden: document.getElementById('room-error').hidden,
		})`)) as { links: { text: string; title: string }[]; errorHidden: boolean };
		await clickLink(window, 'C:\\fixture\\notes.txt:12');
		await until(window, 'window.roomFileOpened.length === 1');
		const afterOpen = (await window.webContents.executeJavaScript(`({
			opened: [...window.roomFileOpened],
			errorHidden: document.getElementById('room-error').hidden,
		})`)) as { opened: string[]; errorHidden: boolean };
		await clickLink(window, 'C:\\fixture\\CON.txt');
		await until(window, "!document.getElementById('room-error').hidden");
		const refused = (await window.webContents.executeJavaScript(`(() => {
			const alert = document.getElementById('room-error');
			const box = alert.getBoundingClientRect();
			return { opened: [...window.roomFileOpened], role: alert.getAttribute('role'),
				text: alert.textContent, visible: box.width > 0 && box.height > 0 };
		})()`)) as { opened: string[]; role: string | null; text: string; visible: boolean };
		if (evidence) {
			const image = await window.webContents.capturePage();
			await writeFile(join(evidence, 'room-file-links-refused-1440x900.png'), image.toPNG());
		}
		await clickLink(window, 'C:\\fixture\\tool.cmd');
		await until(
			window,
			"document.getElementById('room-error').textContent.startsWith('Shown')",
		);
		const shown = (await window.webContents.executeJavaScript(
			"document.getElementById('room-error').textContent",
		)) as string;
		await clickLink(window, 'C:\\fixture\\notes.txt:12');
		await until(window, "document.getElementById('room-error').hidden");
		await window.webContents.executeJavaScript(`(() => {
			const line = document.getElementById('room-error');
			line.textContent = 'Message not confirmed.';
			line.hidden = false;
		})()`);
		await clickLink(window, 'C:\\fixture\\notes.txt:12');
		await until(window, 'window.roomFileOpened.length === 5');
		const kept = (await window.webContents.executeJavaScript(
			"!document.getElementById('room-error').hidden",
		)) as boolean;
		await writeFile(
			join(root, 'result.json'),
			JSON.stringify({ rendered, afterOpen, refused, shown, kept }),
		);
	} catch (cause: unknown) {
		await writeFile(join(root, 'error.txt'), String(cause));
		process.exitCode = 1;
	} finally {
		window.destroy();
		app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
	}
});
