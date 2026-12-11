import { app, BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// The Room collapse view in a disposable offscreen Team Window over a synthetic Room bridge
// (room-collapse-renderer.ts): which posts fold, what a folded post shows, opening and closing one,
// and the switch surviving a reload. Captures go to the evidence folder when one is given.
const [root, evidence] = process.argv.slice(2);
if (!root) throw new Error('Fixture root required.');
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const step = (name: string): Promise<void> => writeFile(join(root, 'progress.txt'), name);
const FOLDED = [5, 6, 9, 12, 18];
// #13 is the operator's approval of #5, drawn on #5 rather than as a post of its own.
const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19];

void app.whenReady().then(async () => {
	await step('app ready');
	const window = new BrowserWindow({
		show: false,
		useContentSize: true,
		webPreferences: { offscreen: true, sandbox: true },
	});
	const run = async <T>(script: string): Promise<T> =>
		(await window.webContents.executeJavaScript(script)) as T;
	const until = async (condition: string): Promise<void> => {
		for (let attempt = 0; attempt < 100; attempt++) {
			if (await run<unknown>(condition)) return;
			await delay(50);
		}
		throw new Error(`Collapse fixture did not reach: ${condition}`);
	};
	const click = (selector: string): Promise<void> =>
		run(`document.querySelector(${JSON.stringify(selector)}).click()`);
	// For each post: whether its text and header show, its control's state, and whether an
	// operator approval (the pressed thumbs-up) is visible on it.
	const state = (): Promise<
		Record<
			string,
			{
				approval: boolean;
				control: string | null;
				expanded: string | null;
				header: boolean;
				text: boolean;
			}
		>
	> =>
		run(`Object.fromEntries([...document.querySelectorAll('#room-messages article')].map((item) => {
			const shown = (node) => !!node && getComputedStyle(node).display !== 'none' && node.getClientRects().length > 0;
			const control = item.querySelector('.room-collapse-target');
			return [item.dataset.roomId, {
				approval: shown(item.querySelector('.room-message-thumb[aria-pressed="true"]')),
				text: shown(item.querySelector(':scope > p')),
				header: shown(item.querySelector(':scope > strong')) && shown(item.querySelector(':scope > small')),
				control: control && shown(control) ? control.textContent : null,
				expanded: control ? control.getAttribute('aria-expanded') : null,
			}];
		}))`);
	const capture = async (name: string): Promise<void> => {
		if (evidence)
			await writeFile(join(evidence, name), (await window.webContents.capturePage()).toPNG());
	};
	const size = async (width: number, height: number): Promise<void> => {
		window.setContentSize(width, height);
		await delay(50);
		const actual = await run<{ width: number; height: number }>(
			'({ width: innerWidth, height: innerHeight })',
		);
		if (actual.width !== width || actual.height !== height)
			window.setContentSize(width * 2 - actual.width, height * 2 - actual.height);
		await delay(100);
	};
	const load = async (): Promise<void> => {
		await window.loadFile(join(root, 'index.html'));
		await writeFile(join(root, 'ready'), 'room renderer loaded');
		await step('page loaded');
		await until("document.title === 'ROOM_COLLAPSE_READY'");
		await until(`document.querySelectorAll('#room-messages article').length === ${ALL.length}`);
		await click('#room-toggle');
		await delay(100);
	};
	try {
		// A page first: executeJavaScript, which size() measures with, waits for one to load.
		await load();
		await size(2250, 1309);
		await step('room open');
		const emptyRoster = await state();
		await run("window.roomCollapseSetRoster('initial')");
		const off = await state();
		const pressedOff = await run<string>(
			"document.getElementById('room-collapse-toggle').getAttribute('aria-pressed')",
		);
		await capture('collapse-off-2250x1309.png');
		await click('#room-collapse-toggle');
		await delay(100);
		const on = await state();
		const captures: string[] = [];
		for (const [width, height] of [
			[2250, 1309],
			[1440, 900],
		] as const) {
			await size(width, height);
			for (const theme of ['dark', 'light']) {
				await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
				await run(
					"document.getElementById('room-message-17').scrollIntoView({ block: 'nearest' })",
				);
				await delay(100);
				const name = `collapse-on-${String(width)}x${String(height)}-${theme}.png`;
				await capture(name);
				captures.push(name);
			}
		}
		await run("document.documentElement.dataset.theme = 'dark'");
		await size(2250, 1309);
		// A click anywhere on a folded post opens it; its control closes it again.
		await click('#room-message-9');
		await delay(100);
		const opened = (await state())['9'];
		await capture('collapse-opened-9-2250x1309.png');
		await run("window.roomCollapseSetRoster('updated')");
		const changedRoster = await state();
		await run("window.roomCollapseSetRoster('initial')");
		await click('#room-message-9 .room-collapse-target');
		await delay(100);
		const closed = (await state())['9'];
		// The switch is kept for the window: still on after a reload, and still off after one.
		await load();
		await run("window.roomCollapseSetRoster('initial')");
		const reloadedOn = await state();
		await click('#room-collapse-toggle');
		await load();
		await run("window.roomCollapseSetRoster('initial')");
		const reloadedOff = await state();
		await writeFile(
			join(root, 'result.json'),
			JSON.stringify({
				ALL,
				FOLDED,
				captures,
				changedRoster,
				closed,
				emptyRoster,
				off,
				on,
				opened,
				pressedOff,
				reloadedOff,
				reloadedOn,
			}),
		);
	} catch (cause: unknown) {
		await writeFile(join(root, 'error.txt'), String(cause));
		process.exitCode = 1;
	} finally {
		window.destroy();
		app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
	}
});
