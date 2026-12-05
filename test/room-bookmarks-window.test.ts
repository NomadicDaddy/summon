import { expect, test } from 'bun:test';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Record room-message-bookmarks clause 7, in a disposable offscreen Team Window over a synthetic
// Room bridge. The steps and checks are in fixtures/room-bookmarks-electron.ts; set
// ROOM_BOOKMARKS_EVIDENCE to a folder to keep its eight captures.
test('Room bookmarks set, survive a reload, list as text and jump in an Electron window', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-room-bookmarks-'));
	const desktop = fileURLToPath(new URL('../src/desktop/', import.meta.url));
	try {
		for (const name of await readdir(desktop)) {
			if (name.endsWith('.css') || name === 'index.html')
				await copyFile(join(desktop, name), join(root, name));
		}
		for (const [entry, target] of [
			['./fixtures/room-bookmarks-renderer.ts', 'browser'],
			['./fixtures/room-bookmarks-electron.ts', 'node'],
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
			await Bun.file(join(root, 'room-bookmarks-renderer.mjs')).text(),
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
		const evidence = process.env['ROOM_BOOKMARKS_EVIDENCE'];
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const child = Bun.spawn(
			[
				executable,
				join(root, 'room-bookmarks-electron.mjs'),
				root,
				...(evidence ? [evidence] : []),
			],
			{
				env,
				stdout: Bun.file(join(root, 'stdout.txt')),
				stderr: Bun.file(join(root, 'stderr.txt')),
				windowsHide: true,
			},
		);
		try {
			const code = await Promise.race([
				child.exited,
				new Promise<number>((_, reject) =>
					setTimeout(
						() => reject(new Error('Electron bookmarks fixture timed out.')),
						45000,
					),
				),
			]).catch(async (cause: unknown) => {
				const progress = (await Bun.file(join(root, 'progress.txt')).exists())
					? await Bun.file(join(root, 'progress.txt')).text()
					: 'no progress';
				throw new Error(`${String(cause)} at ${progress}`);
			});
			const error = (await Bun.file(join(root, 'error.txt')).exists())
				? await Bun.file(join(root, 'error.txt')).text()
				: '';
			const stderr = await Bun.file(join(root, 'stderr.txt')).text();
			expect({ code, error, stderr }).toEqual({ code: 0, error: '', stderr: '' });
			const result = JSON.parse(await Bun.file(join(root, 'result.json')).text()) as {
				views: {
					theme: string;
					width: number;
					height: number;
					scrollWidth: number;
					clientWidth: number;
					automaticVisible: boolean;
				}[];
				jumps: string[];
			};
			expect(
				result.views.map(({ theme, width, height }) => ({ theme, width, height })),
			).toEqual([
				{ theme: 'dark', width: 2250, height: 1309 },
				{ theme: 'light', width: 2250, height: 1309 },
				{ theme: 'dark', width: 2560, height: 1440 },
				{ theme: 'light', width: 2560, height: 1440 },
				{ theme: 'dark', width: 1920, height: 1200 },
				{ theme: 'light', width: 1920, height: 1200 },
				{ theme: 'dark', width: 1440, height: 900 },
				{ theme: 'light', width: 1440, height: 900 },
			]);
			expect(result.views.every((view) => view.scrollWidth <= view.clientWidth)).toBe(true);
			expect(result.views.every((view) => view.automaticVisible)).toBe(true);
			expect(result.jumps).toEqual([
				'#430 loaded',
				'#20 history',
				'#300 history after a delayed refresh',
				'#430 after a jump that waited on an Older load',
				'#420 loaded, replacing a waiting #20',
			]);
		} finally {
			child.kill();
			await child.exited;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 90000);
