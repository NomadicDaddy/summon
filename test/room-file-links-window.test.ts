import { expect, test } from 'bun:test';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitForReadyChild } from './fixtures/child-readiness.ts';
import { unexpectedChromiumStderr } from './fixtures/chromium-stderr.ts';

// Room file links through the normal Room entry point (setupRoom with the real page and styles) in
// a disposable Electron window: a real click on a path asks the bridge to open it without its line
// suffix. A refusal and a file that is only shown in its folder say so in the Room's message line, and
// the next open clears it, but never another message.
test('Room file links open through the bridge and show a refusal in a disposable window', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-room-file-links-'));
	const desktop = fileURLToPath(new URL('../src/desktop/', import.meta.url));
	try {
		for (const name of await readdir(desktop)) {
			if (name.endsWith('.css') || name === 'index.html')
				await copyFile(join(desktop, name), join(root, name));
		}
		for (const [entry, target] of [
			['./fixtures/room-file-links-renderer.ts', 'browser'],
			['./fixtures/room-file-links-electron.ts', 'node'],
			['../src/desktop/theme-boot.ts', 'browser'],
		] as const) {
			const result = await Bun.build({
				entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
				outdir: root,
				target,
				naming: '[name].mjs',
				external: ['electron'],
			});
			expect(result.success).toBe(true);
		}
		await Bun.write(
			join(root, 'renderer.js'),
			await Bun.file(join(root, 'room-file-links-renderer.mjs')).text(),
		);
		await Bun.write(
			join(root, 'theme-boot.js'),
			await Bun.file(join(root, 'theme-boot.mjs')).text(),
		);
		const electronRoot = fileURLToPath(new URL('../node_modules/electron/', import.meta.url));
		const executable = join(
			electronRoot,
			'dist',
			(await readFile(join(electronRoot, 'path.txt'), 'utf8')).trim(),
		);
		const record = process.env['ROOM_FILE_LINKS_RECORD'];
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const spawnedAt = performance.now();
		const child = Bun.spawn(
			[
				executable,
				join(root, 'room-file-links-electron.mjs'),
				root,
				...(record ? [record] : []),
			],
			{
				env,
				stdout: Bun.file(join(root, 'stdout.txt')),
				stderr: Bun.file(join(root, 'stderr.txt')),
				windowsHide: true,
			},
		);
		try {
			const code = await waitForReadyChild(
				child,
				root,
				'room-file-links fixture',
				20000,
				30000,
				spawnedAt,
			);
			const error = (await Bun.file(join(root, 'error.txt')).exists())
				? await Bun.file(join(root, 'error.txt')).text()
				: '';
			const stderr = await Bun.file(join(root, 'stderr.txt')).text();
			expect({ code, error, stderr: unexpectedChromiumStderr(stderr) }).toEqual({
				code: 0,
				error: '',
				stderr: '',
			});
			const measured = JSON.parse(await Bun.file(join(root, 'result.json')).text()) as {
				rendered: { links: { text: string; title: string }[]; errorHidden: boolean };
				afterOpen: { opened: string[]; errorHidden: boolean };
				refused: { opened: string[]; role: string | null; text: string; visible: boolean };
				shown: string;
				kept: boolean;
			};
			expect(measured.rendered.links).toEqual([
				{ text: 'C:\\fixture\\notes.txt:12', title: 'Open, or show in its folder' },
				{ text: '#1', title: 'View message #1' },
				{ text: 'https://example.test/a', title: 'Open in your browser' },
				{ text: 'C:\\fixture\\CON.txt', title: 'Open, or show in its folder' },
				{ text: 'C:\\fixture\\tool.cmd', title: 'Open, or show in its folder' },
			]);
			expect(measured.rendered.errorHidden).toBe(true);
			expect(measured.afterOpen).toEqual({
				opened: ['C:\\fixture\\notes.txt'],
				errorHidden: true,
			});
			expect(measured.refused.opened).toEqual([
				'C:\\fixture\\notes.txt',
				'C:\\fixture\\CON.txt',
			]);
			expect(measured.refused.role).toBe('alert');
			expect(measured.refused.visible).toBe(true);
			expect(measured.refused.text).toContain('Cannot open C:\\fixture\\CON.txt');
			expect(measured.refused.text).toContain('device name');
			expect(measured.shown).toBe(
				'Shown in its folder. Summon does not open this type directly, because it could run.',
			);
			expect(measured.kept).toBe(true);
		} finally {
			child.kill();
			await child.exited;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 60000);
