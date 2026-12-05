import type { BrowserWindow } from 'electron';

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
	await until(
		"document.querySelector('#room-bookmarks-list li[data-room-id=\"461\"] strong')?.textContent === 'fixture'",
	);
	await until(
		"document.querySelector('#room-bookmarks-list li[data-room-id=\"462\"] strong')?.textContent === 'You'",
	);
	const views = await measureBookmarkViews(window, evidence);
	await run(
		'document.querySelector(\'#room-bookmarks-list li[data-room-id="461"] button[aria-label^="Keep"]\').click()',
	);
	await until(
		'document.querySelector(\'#room-bookmarks-list li[data-room-id="461"] .room-bookmark-auto-label\') === null',
	);
	for (const message of [461, 462])
		await run(
			`document.querySelector('#room-bookmarks-list li[data-room-id="${message}"] button:last-of-type').click()`,
		);
	for (const rule of rules) await toggle(rule, false);
	await until("document.querySelectorAll('#room-bookmarks-list li').length === 7");
	if ((await run("localStorage.getItem('room-read-place:default')")) !== place)
		throw new Error('Automatic bookmarks changed the Room read place.');
	return views;
}
