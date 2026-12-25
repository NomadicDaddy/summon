import { app, BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkAutomaticBookmarkViews } from './room-auto-bookmark-views.ts';
import { bookmarkCount, checkBookmarkCount } from './room-bookmark-count-views.ts';

// Record room-message-bookmarks clause 7: bookmark a loaded message and one older than the
// 300-message tail, each by its button and by B, reload the Window, open the Bookmarks pane, jump
// to each, show a markup first line as text, and measure the pane at 2250x1309 and 1440x900 in
// both themes. No bookmark action may move either Room place marker: each one is compared just
// before and just after. Reloading and auto-read move them on their own terms, as
// operator-room-read-place specifies, and are not bookmark actions.
const [root, evidence] = process.argv.slice(2);
if (!root) throw new Error('Fixture root required.');
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const step = (name: string): Promise<void> => writeFile(join(root, 'progress.txt'), name);

void app.whenReady().then(async () => {
	await step('app ready');
	const window = new BrowserWindow({
		show: false,
		useContentSize: true,
		webPreferences: { offscreen: true, sandbox: true },
	});
	window.webContents.on('console-message', ({ message }) => {
		console.error('renderer:', message);
	});
	const run = async <T>(script: string): Promise<T> =>
		(await window.webContents.executeJavaScript(script)) as T;
	const until = async (condition: string): Promise<void> => {
		for (let attempt = 0; attempt < 100; attempt++) {
			if (await run<unknown>(condition)) return;
			await delay(50);
		}
		const state = await run<unknown>(`(() => {
			const ids = [...document.querySelectorAll('#room-messages article[data-room-id]')].map((a) => Number(a.dataset.roomId));
			const older = document.getElementById('room-load-older');
			return { first: ids[0], last: ids.at(-1), count: ids.length, active: document.activeElement?.id,
				older: { hidden: older.hidden, disabled: older.disabled }, jumpLog: window.jumpLog,
				error: document.getElementById('room-error').hidden ? null : document.getElementById('room-error').textContent };
		})()`);
		throw new Error(
			`Bookmarks fixture did not reach: ${condition}; Room ${JSON.stringify(state)}`,
		);
	};
	const click = (selector: string): Promise<void> =>
		run(`document.querySelector(${JSON.stringify(selector)}).click()`);
	// Real key input on a message's Reply button: B toggles the message that holds the focus.
	const pressB = async (id: number): Promise<void> => {
		await run(`document.querySelector('#room-message-${id} .room-message-reply').focus()`);
		window.webContents.focus();
		window.webContents.sendInputEvent({ keyCode: 'B', type: 'keyDown' });
		window.webContents.sendInputEvent({ keyCode: 'b', type: 'char' });
		window.webContents.sendInputEvent({ keyCode: 'B', type: 'keyUp' });
	};
	const marked = (id: number): string =>
		`document.querySelector('#room-message-${id} .room-bookmark')?.getAttribute('aria-pressed') === 'true' && document.querySelector('#room-message-${id} .room-bookmark-mark')?.textContent === '★ Bookmarked'`;
	const place = (): Promise<string> => run("localStorage.getItem('room-read-place:default')");
	const keepsPlace = async (label: string, action: () => Promise<void>): Promise<void> => {
		const before = await place();
		await action();
		const after = await place();
		if (after !== before)
			throw new Error(`${label} moved the Room place: ${before} -> ${after}`);
	};
	const saved = (): Promise<{ id: number; at: string }[]> =>
		run(
			"(() => { const saved = JSON.parse(localStorage.getItem('room-bookmarks:default')); return saved.bookmarks ?? saved; })()",
		);
	try {
		await window.loadFile(join(root, 'index.html'));
		await writeFile(join(root, 'ready'), 'room renderer loaded');
		await until("document.title === 'ROOM_BOOKMARKS_READY'");
		await until("document.querySelectorAll('#room-messages article').length === 300");
		await click('#room-toggle');
		await until(bookmarkCount(2));
		await step('room opened');
		// A loaded message by its button, and the next one by B.
		await keepsPlace('Bookmark on #300', async () => {
			await click('#room-message-300 .room-bookmark');
			await until(marked(300));
			await until(bookmarkCount(3));
		});
		await keepsPlace('B on #301', async () => {
			await pressB(301);
			await until(marked(301));
		});
		// #430 is loaded and unread (the marker is at #400): the loaded-path jump target below.
		await keepsPlace('Bookmark on #430', async () => {
			await click('#room-message-430 .room-bookmark');
			await until(marked(430));
		});
		await step('loaded messages bookmarked');
		// Older than the tail: the place path loads its page, then the same two ways.
		await run(
			"document.getElementById('room-messages').dispatchEvent(new CustomEvent('room-place-jump', { detail: 20 }))",
		);
		await until("!!document.getElementById('room-message-20')");
		await keepsPlace('Bookmark on #20', async () => {
			await click('#room-message-20 .room-bookmark');
			await until(marked(20));
		});
		await keepsPlace('B on #19', async () => {
			await pressB(19);
			await until(marked(19));
		});
		const before = (await saved()).map((entry) => entry.id).sort((a, b) => a - b);
		if (JSON.stringify(before) !== JSON.stringify([5, 19, 20, 300, 301, 430, 999]))
			throw new Error(`Saved bookmarks are wrong: ${JSON.stringify(before)}`);
		await step('older messages bookmarked');
		// A restart: the Window loads again from its saved state.
		await window.loadFile(join(root, 'index.html'));
		await until("document.title === 'ROOM_BOOKMARKS_READY'");
		await until("document.querySelectorAll('#room-messages article').length === 300");
		await until(marked(300));
		await click('#room-toggle');
		await until(bookmarkCount(7));
		// Opening returns to the saved left-off place, a history page; Latest goes back to the tail.
		await delay(300);
		if (!(await run<boolean>("document.getElementById('room-show-latest').hidden"))) {
			await until("!document.getElementById('room-show-latest').disabled");
			await click('#room-show-latest');
			await until("document.getElementById('room-show-latest').hidden");
		}
		await until("!!document.getElementById('room-message-430')");
		await click('#room-bookmarks-toggle');
		await until("document.querySelectorAll('#room-bookmarks-list li').length === 7");
		await until(
			"!document.querySelector('#room-bookmarks-list li[data-room-id=\"300\"] p').textContent.startsWith('Looking')",
		);
		const listed = await run<{
			order: number[];
			first300: string;
			elements: number;
			gone: string;
			beyond: string;
			status: string;
			title: string;
		}>(`(() => {
			const entry = (id) => document.querySelector('#room-bookmarks-list li[data-room-id="' + id + '"]');
			return {
				order: [...document.querySelectorAll('#room-bookmarks-list li')].map((li) => Number(li.dataset.roomId)),
				first300: entry(300).querySelector('p').textContent,
				elements: document.querySelectorAll('#room-bookmarks-list b, #room-bookmarks-list img').length,
				gone: entry(999).querySelector('.room-bookmark-note').textContent,
				beyond: entry(5).querySelector('.room-bookmark-note').textContent,
				status: document.getElementById('room-bookmarks-status').textContent,
				title: document.title,
			};
		})()`);
		const expected = [...(await saved())]
			.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id)
			.map((entry) => entry.id);
		if (
			JSON.stringify(listed.order) !== JSON.stringify(expected) ||
			listed.order.slice(-2).join() !== '999,5' ||
			listed.first300 !== '<b>bold</b> & <img src=x onerror="document.title=\'INJECTED\'">' ||
			listed.elements !== 0 ||
			listed.title !== 'ROOM_BOOKMARKS_READY' ||
			!listed.gone.includes('no longer exists') ||
			!listed.beyond.includes('older than the Room history') ||
			listed.status !== '7 of 200 bookmarks, newest first.'
		)
			throw new Error(`Bookmarks pane is wrong: ${JSON.stringify({ listed, expected })}`);
		await step('pane listed');
		const views = await checkAutomaticBookmarkViews(window, evidence, until);
		// Jumps (Roger F2 on 72295fa): the loaded target first, the older one second, and each asserts
		// which path ran. Latest is hidden while the live tail shows and visible on a history page.
		const jumps: string[] = [];
		const browsing = (): Promise<boolean> =>
			run("!document.getElementById('room-show-latest').hidden");
		const rendered = (id: number): Promise<boolean> =>
			run(`!!document.getElementById('room-message-${id}')`);
		const landed = (id: number): string =>
			`document.activeElement?.id === 'room-message-${id}' && document.activeElement.classList.contains('room-bookmark-target')`;
		const press = (id: number): Promise<void> =>
			click(`#room-bookmarks-list li[data-room-id="${id}"] button`);
		if (!(await rendered(430)) || (await browsing()))
			throw new Error('#430 is not on the live tail before its jump.');
		// Unread #430 dwells on screen past the 1 s auto-read threshold; the read rules leave the
		// marker where it is, since #401 onward was never seen in an unbroken run.
		await keepsPlace('Jump to loaded #430', async () => {
			await press(430);
			await until(landed(430));
			await delay(1200);
		});
		if (await browsing()) throw new Error('The loaded jump to #430 loaded a history page.');
		jumps.push('#430 loaded');
		if (await rendered(20)) throw new Error('#20 is already drawn before its jump.');
		await keepsPlace('Jump to older #20', async () => {
			await press(20);
			await until(landed(20));
		});
		if (!(await browsing())) throw new Error('The jump to #20 did not load its history page.');
		jumps.push('#20 history');
		// Pressed while a Room refresh is in flight: the place path waits for it, then jumps.
		if (await rendered(300)) throw new Error('#300 is already drawn before its jump.');
		await run('window.readDelay = 900');
		await until('window.readInFlight === true');
		await keepsPlace('Jump to #300 during a refresh', async () => {
			await press(300);
			await until(landed(300));
		});
		await run('window.readDelay = 0');
		jumps.push('#300 history after a delayed refresh');
		// Each jump below logs its settle outcome, so the test sees which one ran and which was replaced.
		await run(
			"window.trace = []; window.mark = (what) => window.trace.push(Math.round(performance.now()) + ' ' + what); window.jumpTo = (id) => (window.mark('dispatch ' + id), document.getElementById('room-messages').dispatchEvent(new CustomEvent('room-place-jump', { detail: { id, settle: (e) => (window.mark('settle ' + id + ' ' + (e ? e.message : 'ok')), window.jumpLog.push(id + ':' + (e ? e.message : 'ok'))) } }))); true",
		);
		const dispatch = (id: number): Promise<void> => run(`window.jumpTo(${id})`);
		// Roger #65194: jump A waits on a delayed Older load, and B comes one task after that load
		// is drawn, so after it settles but before a poll or a scroll-started load could drain A.
		// Every load drains the queue, so A has already started and B waits behind it; before the
		// fix, B ran at once and the stale A landed after it.
		await run(
			"window.jumpLog = []; window.beforeDelay = 600; new MutationObserver((_, watch) => { if (!document.getElementById('room-message-261')) return; watch.disconnect(); window.mark('261 drawn'); Promise.resolve().then(() => 0).then(() => 0).then(() => window.jumpTo(430)); }).observe(document.getElementById('room-messages'), { childList: true })",
		);
		// Older is disabled while any load runs, and a short page at the bottom loads Newer by itself,
		// so check and click in one renderer task, retrying until a click lands.
		await until(
			"(() => { const b = document.getElementById('room-load-older'); if (b.disabled) return false; window.mark('older clicked'); b.click(); return true; })()",
		);
		await dispatch(20);
		await until("window.jumpLog.includes('430:ok')");
		await run('window.beforeDelay = 0');
		await delay(1500);
		const ordered = await run<{ log: string[]; at: string | undefined; trace: string[] }>(
			'({ log: window.jumpLog, at: document.activeElement?.id, trace: window.trace })',
		);
		if (evidence) await writeFile(join(evidence, 'jump-trace.json'), JSON.stringify(ordered));
		if (ordered.log.join() !== '20:ok,430:ok' || ordered.at !== 'room-message-430')
			throw new Error(`A stale jump ran after a newer one: ${JSON.stringify(ordered)}`);
		jumps.push('#430 after a jump that waited on an Older load');
		// Morticia F3: a history jump to #20 waits behind a delayed Room poll; the operator then
		// Jumps from the pane to #420, already drawn. #420 replaces #20, which settles as replaced.
		if (await rendered(20)) throw new Error('#20 is drawn before the F3 check.');
		if (!(await rendered(420))) throw new Error('#420 is not drawn before the F3 check.');
		await run('window.jumpLog = []; window.readDelay = 900');
		await until('window.readInFlight === true');
		await dispatch(20);
		await keepsPlace('Bookmark #420 by B', async () => {
			await pressB(420);
			await until(marked(420));
		});
		await until(
			'document.querySelector(\'#room-bookmarks-list li[data-room-id="420"]\') !== null',
		);
		await press(420);
		await until(landed(420));
		await run('window.readDelay = 0');
		await delay(1500);
		const replaced = await run<{ log: string[]; at: string | undefined; twenty: boolean }>(
			"({ log: window.jumpLog, at: document.activeElement?.id, twenty: !!document.getElementById('room-message-20') })",
		);
		if (
			replaced.log.join() !== '20:A later jump replaced this one.' ||
			replaced.at !== 'room-message-420' ||
			replaced.twenty
		)
			throw new Error(`A waiting jump overrode a loaded one: ${JSON.stringify(replaced)}`);
		jumps.push('#420 loaded, replacing a waiting #20');
		// Remove from the pane: the gone message goes, the rest stay.
		await keepsPlace('Remove #999', async () => {
			await click('#room-bookmarks-list li[data-room-id="999"] button:last-of-type');
			await until("document.querySelectorAll('#room-bookmarks-list li').length === 7");
		});
		// B on a bookmarked message removes its bookmark: #430 is on the page the last jump drew.
		await keepsPlace('B on #430', async () => {
			await pressB(430);
			await until(`!(${marked(430)})`);
		});
		const after = (await saved()).map((entry) => entry.id).sort((a, b) => a - b);
		if (JSON.stringify(after) !== JSON.stringify([5, 19, 20, 300, 301, 420]))
			throw new Error(`Removing kept the wrong bookmarks: ${JSON.stringify(after)}`);
		await step('short-window queued jump and failure');
		const devtools = window.webContents.debugger;
		devtools.attach('1.3');
		await devtools.sendCommand('Emulation.setDeviceMetricsOverride', {
			width: 760,
			height: 480,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await until('innerHeight === 480 && document.getElementById("room-messages").inert');
		await run('window.readDelay = 1800; window.beforeDelay = 150');
		await until('window.readInFlight === true');
		await keepsPlace('Short queued Jump after reopening', async () => {
			await press(20);
			await until(
				'document.querySelector(\'#room-bookmarks-list li[data-room-id="20"] .room-bookmark-note\')?.textContent.includes("Going to")',
			);
			await run(`(() => {
				const pane = document.getElementById('room-bookmarks');
				const toggle = document.getElementById('room-bookmarks-toggle');
				if (!pane.hidden) toggle.click();
				toggle.click();
				if (!document.getElementById('room-messages').inert)
					throw new Error('The reopened pane did not cover the conversation.');
			})()`);
			await until(
				`(${landed(20)}) && document.getElementById('room-bookmarks').hidden && !document.getElementById('room-messages').inert`,
			);
		});
		await run('window.readDelay = 0');
		await click('#room-bookmarks-toggle');
		await until(
			'document.querySelector(\'#room-bookmarks-list li[data-room-id="301"] p\')?.textContent.startsWith("Fixture") && !document.getElementById("room-message-301")',
		);
		await keepsPlace('Short Jump history failure', async () => {
			await run(`(() => {
				const jump = document.querySelector('#room-bookmarks-list li[data-room-id="301"] button');
				window.beforeFailure = { cursor: 302, remaining: 2 };
				jump.focus();
				jump.click();
				jump.blur();
			})()`);
			await until(`(() => {
				const entry = document.querySelector('#room-bookmarks-list li[data-room-id="301"]');
				return document.getElementById('room-messages').inert &&
					document.activeElement === entry.querySelector('button') &&
					entry.querySelector('.room-bookmark-note').textContent.includes('Fixture history unavailable');
			})()`);
		});
		devtools.detach();
		await checkBookmarkCount(window, evidence, until);
		await writeFile(join(root, 'result.json'), JSON.stringify({ listed, views, jumps, after }));
	} catch (cause: unknown) {
		await writeFile(join(root, 'error.txt'), String(cause));
		process.exitCode = 1;
	} finally {
		window.destroy();
		app.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
	}
});
