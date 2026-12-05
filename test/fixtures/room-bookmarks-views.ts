import type { BrowserWindow } from 'electron';

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The Bookmarks pane at the four desktop viewports, dark and light: its overflow and the Bookmarked
 * label's colours, with a capture of each view when an evidence folder is given.
 */
export async function measureBookmarkViews(
	window: BrowserWindow,
	evidence: string | undefined,
): Promise<object[]> {
	const run = async <T>(script: string): Promise<T> =>
		(await window.webContents.executeJavaScript(script)) as T;
	const views: object[] = [];
	for (const [width, height] of [
		[2250, 1309],
		[2560, 1440],
		[1920, 1200],
		[1440, 900],
	] as const) {
		window.setContentSize(width, height);
		await delay(50);
		const size = await run<{ width: number; height: number }>(
			'({ width: innerWidth, height: innerHeight })',
		);
		if (size.width !== width || size.height !== height)
			window.setContentSize(width * 2 - size.width, height * 2 - size.height);
		await delay(50);
		for (const theme of ['dark', 'light']) {
			await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
			await delay(100);
			const measured = await run<Record<string, unknown>>(`({
				width: innerWidth, height: innerHeight,
				scrollWidth: document.getElementById('room-bookmarks').scrollWidth,
				clientWidth: document.getElementById('room-bookmarks').clientWidth,
				automaticVisible: (() => {
					const pane = document.getElementById('room-bookmarks').getBoundingClientRect();
					const auto = document.querySelector('#room-bookmarks-list .room-bookmark-auto-label').getBoundingClientRect();
					return auto.top >= pane.top && auto.bottom <= pane.bottom;
				})(),
				mark: getComputedStyle(document.querySelector('#room-message-300 .room-bookmark-mark')).color,
				markBorder: getComputedStyle(document.querySelector('#room-message-300 .room-bookmark-mark')).borderTopColor,
			})`);
			views.push({ ...measured, theme });
			if (evidence)
				await writeFile(
					join(evidence, `bookmarks-${width}-${height}-${theme}.png`),
					(await window.webContents.capturePage()).toPNG(),
				);
		}
	}
	return views;
}
