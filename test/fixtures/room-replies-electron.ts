import { app, BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Record room-message-reply-list in a disposable offscreen Team Window over the synthetic Room in
// room-replies-renderer.ts. Captures go to the evidence folder when one is given.
const [root, evidence] = process.argv.slice(2);
if (!root) throw new Error('Fixture root required.');
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const step = (name: string): Promise<void> => writeFile(join(root, 'progress.txt'), name);
const list = (id: number): string => `#room-message-${id} > .room-reply-list`;

void app.whenReady().then(async () => {
	const window = new BrowserWindow({
		show: false,
		useContentSize: true,
		width: 1440,
		height: 900,
		webPreferences: { offscreen: true, sandbox: true },
	});
	const run = async <T>(script: string): Promise<T> =>
		(await window.webContents.executeJavaScript(script)) as T;
	const until = async (condition: string): Promise<void> => {
		for (let attempt = 0; attempt < 100; attempt++) {
			if (await run<unknown>(condition)) return;
			await delay(50);
		}
		throw new Error(`Replies fixture did not reach: ${condition}`);
	};
	const enter = async (selector: string): Promise<void> => {
		await run(`document.querySelector(${JSON.stringify(selector)}).focus()`);
		window.webContents.focus();
		window.webContents.sendInputEvent({ keyCode: 'Return', type: 'keyDown' });
		window.webContents.sendInputEvent({ keyCode: '\r', type: 'char' });
		window.webContents.sendInputEvent({ keyCode: 'Return', type: 'keyUp' });
	};
	const row = (id: number): Promise<object | null> =>
		run(`(() => {
			const row = document.querySelector('${list(id)}');
			const more = row?.querySelector('button');
			return row && {
				links: [...row.querySelectorAll('a')].map((link) => link.textContent).join(' '),
				names: [...row.querySelectorAll('a')].slice(0, 1).map((link) => link.getAttribute('aria-label')).join(),
				more: more ? more.textContent + ' ' + more.getAttribute('aria-expanded') : null,
			};
		})()`);
	const links = (id: number, count: number): string =>
		`document.querySelectorAll('${list(id)} a').length === ${count}`;
	const landed = (id: number): string =>
		`document.activeElement?.id === 'room-message-${id}' && document.activeElement.classList.contains('room-reference-target')`;
	const browsing = (): Promise<boolean> =>
		run("!document.getElementById('room-show-latest').hidden");
	try {
		await window.loadFile(join(root, 'index.html'));
		await writeFile(join(root, 'ready'), 'room renderer loaded');
		await until("document.title === 'ROOM_REPLIES_READY'");
		// 299 rows: the thumbs-up #349 is drawn on #342.
		await until("document.querySelectorAll('#room-messages > article').length === 299");
		const place = (): Promise<string> => run("localStorage.getItem('room-read-place:default')");
		const before = await place();
		await run("document.getElementById('room-toggle').click()");
		await until(links(343, 5));
		const rows: Record<string, object | null> = {};
		for (const id of [340, 341, 342, 343, 350]) rows[id] = await row(id);
		await step('rows drawn');

		// A reader at the bottom keeps following when a reply grows a row above.
		await run('window.appendReply(341)');
		await until(links(341, 2));
		await delay(100);
		const fromBottom = await run<number>(
			"(() => { const log = document.getElementById('room-messages'); return Math.round(log.scrollHeight - log.scrollTop - log.clientHeight); })()",
		);

		await enter(`${list(343)} button`);
		await until(links(343, 8));
		const toggleFocused = await run<boolean>(
			`document.activeElement === document.querySelector('${list(343)} button')`,
		);
		rows['343 expanded'] = await row(343);
		// A new reply leaves the opened list open, and the focused link focused.
		await run(`document.querySelector('${list(343)} a:nth-of-type(6)').focus()`);
		await run('window.appendReply(343)');
		await until(links(343, 9));
		const focusKept = await run<string>("document.activeElement.getAttribute('href')");
		await step('live replies');

		const jumps: string[] = [];
		await enter(`${list(343)} a:nth-of-type(6)`);
		await until(landed(355));
		jumps.push(`#355 ${(await browsing()) ? 'history' : 'loaded'}`);
		const kept = (await place()) === before;

		const views: object[] = [];
		const devtools = window.webContents.debugger;
		devtools.attach('1.3');
		// An offscreen page draws no focus ring unless it is told it has the focus.
		await devtools.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
		for (const [width, height] of [
			[2250, 1309],
			[2560, 1440],
			[1920, 1200],
			[1440, 900],
			[760, 600],
			[390, 844],
			[360, 800],
		] as const) {
			await devtools.sendCommand('Emulation.setDeviceMetricsOverride', {
				width,
				height,
				deviceScaleFactor: 1,
				mobile: false,
			});
			await until(`innerWidth === ${width} && innerHeight === ${height}`);
			// The Window is never narrower than 760. Below that, the Room pane alone fills the page, so
			// the phone widths measure how the row wraps rather than how the Window's columns overflow.
			if (width < 760)
				await run(
					"Object.assign(document.getElementById('room').style, { position: 'fixed', inset: '0' }); true",
				);
			for (const theme of ['dark', 'light']) {
				await run(`document.documentElement.dataset.theme = '${theme}'`);
				await run(
					`document.getElementById('room-message-343').scrollIntoView({ block: 'center' })`,
				);
				// A key press first, so the browser draws its keyboard focus ring.
				window.webContents.sendInputEvent({ keyCode: 'Shift', type: 'keyDown' });
				window.webContents.sendInputEvent({ keyCode: 'Shift', type: 'keyUp' });
				await run(`document.querySelector('${list(343)} a:nth-of-type(6)').focus()`);
				await delay(200);
				views.push(
					await run(`(() => {
						const item = document.getElementById('room-message-343').getBoundingClientRect();
						const parts = [...document.querySelectorAll('${list(343)} a, ${list(343)} button')];
						return {
							view: innerWidth + 'x' + innerHeight + ' ${theme}',
							inside: parts.every((part) => {
								const box = part.getBoundingClientRect();
								return box.width > 0 && box.left >= item.left && box.right <= item.right + 0.5 && box.right <= innerWidth;
							}),
							ring: getComputedStyle(document.activeElement).outlineStyle !== 'none',
						};
					})()`),
				);
				if (evidence)
					await writeFile(
						join(evidence, `replies-${width}-${height}-${theme}.png`),
						(await window.webContents.capturePage()).toPNG(),
					);
			}
		}
		await run("document.getElementById('room').removeAttribute('style')");
		await step('views measured');

		await run(
			"document.getElementById('room-messages').dispatchEvent(new CustomEvent('room-place-jump', { detail: 20 }))",
		);
		await until(links(20, 1));
		if (await run<boolean>("!!document.getElementById('room-message-70')"))
			throw new Error('#70 is already drawn before its jump.');
		// Repeated clicks: the first loads #70's page, the second waits and the third replaces it. The
		// replaced jump is not a failure, so nothing is reported (Morticia #117884).
		await run(
			`(() => { const link = document.querySelector('${list(20)} a'); link.click(); link.click(); link.click(); })()`,
		);
		await until(landed(70));
		await delay(200);
		const falseError = await run<string | null>(
			"document.getElementById('room-error').hidden ? null : document.getElementById('room-error').textContent",
		);
		jumps.push(`#70 ${(await browsing()) ? 'history' : 'loaded'}`);
		await step('jumps');

		await run('window.failReplies = true; window.appendReply(341); true');
		await until(
			"document.getElementById('room-error').textContent === 'Could not read Room replies: Fixture replies unavailable.'",
		);
		await run('window.failReplies = false');
		await until("!document.getElementById('room-show-latest').disabled");
		await run("document.getElementById('room-show-latest').click()");
		await until(links(341, 3));
		await writeFile(
			join(root, 'result.json'),
			JSON.stringify({
				rows,
				fromBottom,
				toggleFocused,
				focusKept,
				kept,
				views,
				jumps,
				falseError,
			}),
		);
		devtools.detach();
		app.exit(0);
	} catch (error) {
		await writeFile(join(root, 'error.txt'), String(error));
		app.exit(1);
	}
});
