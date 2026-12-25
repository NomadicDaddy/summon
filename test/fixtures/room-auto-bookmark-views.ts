import type { BrowserWindow } from 'electron';

import { bookmarkCount } from './room-bookmark-count-views.ts';
import { measureBookmarkViews } from './room-bookmarks-views.ts';

export async function checkAutomaticBookmarkViews(
	window: BrowserWindow,
	evidence: string | undefined,
	until: (condition: string) => Promise<void>,
): Promise<object[]> {
	const run = (script: string): Promise<unknown> => window.webContents.executeJavaScript(script);
	const id = (rule: string): string => `room-bookmark-auto-${rule}`;
	const rules = ['mentions', 'replies', 'sent'];
	const ready = (rule: string, enabled: boolean): string =>
		`!document.getElementById('${id(rule)}').disabled && document.getElementById('${id(rule)}').checked === ${String(enabled)}`;
	const toggle = async (rule: string, enabled: boolean): Promise<void> => {
		await until(ready(rule, !enabled));
		await run(`document.getElementById('${id(rule)}').click()`);
		await until(ready(rule, enabled));
	};
	const place = await run("localStorage.getItem('room-read-place:default')");
	for (const rule of rules) await toggle(rule, true);
	await run('window.appendBookmarkFixtures()');
	await until(
		"document.querySelectorAll('#room-bookmarks-list .room-bookmark-auto-label').length === 2",
	);
	await until(bookmarkCount(9));
	await until(
		"document.querySelector('#room-bookmarks-list li[data-room-id=\"461\"] strong')?.textContent === 'fixture'",
	);
	await until(
		"document.querySelector('#room-bookmarks-list li[data-room-id=\"462\"] strong')?.textContent === 'You'",
	);
	const views = await measureBookmarkViews(window, evidence);
	const button = (message: number, action: string): string =>
		`document.querySelector('#room-bookmarks-list li[data-room-id="${message}"] button[aria-label^="${action}"]')`;
	const focusVisible = `(() => {
		const pane = document.getElementById('room-bookmarks');
		const target = document.activeElement;
		if (target === pane) return true;
		const bounds = target.getBoundingClientRect();
		const top = pane.getBoundingClientRect().top + pane.clientTop;
		return pane.contains(target) && bounds.top >= top && bounds.bottom <= top + pane.clientHeight;
	})()`;
	const pressEnter = (): void => {
		window.webContents.focus();
		window.webContents.sendInputEvent({ keyCode: 'Enter', type: 'keyDown' });
		window.webContents.sendInputEvent({ keyCode: '\r', type: 'char' });
		window.webContents.sendInputEvent({ keyCode: 'Enter', type: 'keyUp' });
	};
	await run(
		`${button(462, 'Keep')}.scrollIntoView({ block: 'center' }); ${button(462, 'Keep')}.focus()`,
	);
	await until(
		`document.getElementById('room-bookmarks').scrollTop > 0 && document.activeElement === ${button(462, 'Keep')} && ${focusVisible}`,
	);
	pressEnter();
	await until(`${button(462, 'Keep')} === null`);
	await until(bookmarkCount(9));
	await until(`document.activeElement === ${button(462, 'Jump')} && ${focusVisible}`);
	await run(`${button(461, 'Remove')}.focus()`);
	await run(`(() => {
		const pane = document.getElementById('room-bookmarks');
		pane.scrollTop += document.activeElement.getBoundingClientRect().top - pane.getBoundingClientRect().top - 30;
	})()`);
	await until(
		`document.getElementById('room-bookmarks').scrollTop > 0 && document.activeElement === ${button(461, 'Remove')} && ${focusVisible}`,
	);
	pressEnter();
	await until(`${button(461, 'Remove')} === null`);
	await until(bookmarkCount(8));
	await until(focusVisible);
	await run(`${button(462, 'Remove')}.click()`);
	for (const rule of rules) await toggle(rule, false);
	await until("document.querySelectorAll('#room-bookmarks-list li').length === 7");
	await until(bookmarkCount(7));
	if ((await run("localStorage.getItem('room-read-place:default')")) !== place)
		throw new Error('Automatic bookmarks changed the Room read place.');
	return views;
}
