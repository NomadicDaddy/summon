import type { BrowserWindow } from 'electron';

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const bookmarkCount = (total: number): string =>
	`document.getElementById('room-bookmarks-toggle').textContent.trim() === ${JSON.stringify(total ? `Bookmarks (${total})` : 'Bookmarks')}`;

export async function checkBookmarkCount(
	window: BrowserWindow,
	evidence: string | undefined,
	until: (condition: string) => Promise<void>,
): Promise<void> {
	const run = <T>(script: string): Promise<T> =>
		window.webContents.executeJavaScript(script) as Promise<T>;
	const toggle = "document.getElementById('room-bookmarks-toggle')";
	const pane = "document.getElementById('room-bookmarks')";
	const button = "document.querySelector('#room-messages article:last-of-type .room-bookmark')";
	await run(`if (!${pane}.hidden) ${toggle}.click()`);
	await run("window.selectBookmarkFixtureTeam('count-empty')");
	await until(`(${bookmarkCount(0)}) && ${pane}.hidden && ${button} !== null`);
	await run(`${button}.click()`);
	await until(bookmarkCount(1));
	await run(`${button}.click()`);
	await until(bookmarkCount(0));

	const at = '2026-11-12T00:00:00.000Z';
	const manual = Array.from({ length: 200 }, (_, index) => ({ id: 1001 + index, at }));
	await run(
		`localStorage.setItem('room-bookmarks:named:count-full', ${JSON.stringify(JSON.stringify(manual))});
		window.selectBookmarkFixtureTeam('count-full')`,
	);
	await until(`(${bookmarkCount(200)}) && ${pane}.hidden`);
	await run(`${button}.click()`);
	await until(
		"document.getElementById('room-error').textContent.includes('already has 200 bookmarks')",
	);
	await until(bookmarkCount(200));

	const devtools = window.webContents.debugger;
	devtools.attach('1.3');
	try {
		await devtools.sendCommand('Emulation.setDeviceMetricsOverride', {
			width: 760,
			height: 600,
			deviceScaleFactor: 1,
			mobile: false,
		});
		for (const theme of ['dark', 'light']) {
			await run(`document.documentElement.dataset.theme = '${theme}'`);
			await until(`(() => {
				const header = document.querySelector('#room .room-header').getBoundingClientRect();
				const controls = [...document.querySelectorAll('#room .room-header h2, #room .room-header-actions button')];
				return innerWidth === 760 && controls.length === 4 && controls.every((element) => {
					const bounds = element.getBoundingClientRect();
					const range = document.createRange();
					range.selectNodeContents(element);
					return bounds.width > 0 && bounds.left >= header.left && bounds.right <= header.right &&
						element.scrollWidth <= element.clientWidth && range.getClientRects().length === 1;
				});
			})()`);
			if (evidence)
				await writeFile(
					join(evidence, `bookmark-count-760-${theme}.png`),
					(await window.webContents.capturePage()).toPNG(),
				);
		}
	} finally {
		devtools.detach();
	}

	const automatic = {
		bookmarks: Array.from({ length: 200 }, (_, index) => ({
			id: 263 + index,
			at,
			automatic: true,
		})),
		automatic: { through: 462, startedAfter: { mentions: 462, replies: null, sent: null } },
	};
	await run(
		`localStorage.setItem('room-bookmarks:named:count-automatic', ${JSON.stringify(JSON.stringify(automatic))});
		window.selectBookmarkFixtureTeam('count-automatic')`,
	);
	const incoming = await run<number>('window.appendBookmarkCountMention()');
	await until(`(() => {
		const saved = JSON.parse(localStorage.getItem('room-bookmarks:named:count-automatic')).bookmarks;
		return saved.some((bookmark) => bookmark.id === ${incoming}) &&
			!saved.some((bookmark) => bookmark.id === 263);
	})()`);
	await until(`(${bookmarkCount(200)}) && ${pane}.hidden`);
}
