import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitForReadyChild } from './fixtures/child-readiness.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

/**
 * The Team Window as a whole never scrolls (#12148). Page Up in a teammate's terminal let a focused
 * element below the window scroll the page, pushing every column into a strip at the top that no
 * key could undo. Real stylesheets; a focused box 1,200px below the terminal area, and the marker a
 * thumbs-up leaves on the last of 80 Room messages, which must stay inside the scrolling list.
 */
test('neither focus below the window nor a jump to a Room reaction scrolls the page', async () => {
	const fixture = await mailHarness();
	try {
		const built = await Bun.build({
			entrypoints: [
				fileURLToPath(new URL('./fixtures/window-clip-electron.ts', import.meta.url)),
			],
			outdir: fixture.root,
			target: 'node',
			naming: '[name].mjs',
			external: ['electron'],
		});
		expect(built.success).toBe(true);
		const css = await Promise.all(
			['theme.css', 'style.css', 'room.css', 'room-references.css'].map((name) =>
				readFile(new URL(`../src/desktop/${name}`, import.meta.url), 'utf8'),
			),
		);
		const message =
			'<div class="room-message"><strong>Ann</strong><small>10:00</small><p>Hello</p></div>';
		const marker = '<span class="room-reaction-anchor" id="marker"></span></small>';
		const messages = message.repeat(79) + message.replace('</small>', marker);
		await writeFile(
			join(fixture.root, 'clip.html'),
			`<html><head><style>${css.join('\n')}</style></head><body><aside id="sidebar"></aside><main><div id="terminals"><div class="terminal-pane"></div><textarea id="below" style="position:absolute;left:0;top:2000px;width:10px;height:10px"></textarea></div><div style="display:flex;flex-direction:column;height:300px"><div id="room-messages">${messages}</div></div></main></body></html>`,
		);
		const electronRoot = fileURLToPath(new URL('../node_modules/electron/', import.meta.url));
		const executable = join(
			electronRoot,
			'dist',
			(await readFile(join(electronRoot, 'path.txt'), 'utf8')).trim(),
		);
		const env: NodeJS.ProcessEnv = { ...process.env, SUMMON_HOME: fixture.records };
		delete env.ELECTRON_RUN_AS_NODE;
		const spawnedAt = performance.now();
		const child = Bun.spawn(
			[executable, join(fixture.root, 'window-clip-electron.mjs'), fixture.root],
			{
				env,
				stdout: Bun.file(join(fixture.root, 'stdout.txt')),
				stderr: Bun.file(join(fixture.root, 'stderr.txt')),
				windowsHide: true,
			},
		);
		try {
			const code = await waitForReadyChild(
				child,
				fixture.root,
				'window-clip fixture',
				30000,
				10000,
				spawnedAt,
			);
			const [out, error] = await Promise.all([
				Bun.file(join(fixture.root, 'stdout.txt')).text(),
				Bun.file(join(fixture.root, 'stderr.txt')).text(),
			]);
			expect({ code, error: code ? error : '' }).toEqual({ code: 0, error: '' });
			const line = out.split(/\r?\n/).find((text) => text.startsWith('WINDOW_CLIP ')) ?? '';
			expect(line).not.toBe('');
			expect(JSON.parse(line.slice('WINDOW_CLIP '.length))).toEqual({
				body: 0,
				bodyTop: 0,
				focused: true,
				page: 0,
				pageFits: true,
				room: { inView: true, page: 0, scrolled: true },
				terminals: 0,
			});
		} finally {
			child.kill();
			await child.exited;
		}
	} finally {
		await fixture.dispose();
	}
}, 60000);
