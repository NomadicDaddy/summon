import { expect, test } from 'bun:test';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitForReadyChild } from './fixtures/child-readiness.ts';
import { unexpectedChromiumStderr } from './fixtures/chromium-stderr.ts';

// Record room-message-reply-list, in a disposable offscreen Team Window over a synthetic Room. The
// steps are in fixtures/room-replies-electron.ts; set ROOM_REPLIES_EVIDENCE to a folder to keep
// the captures.
test('a Room message lists its replies, expands them and jumps to each', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-room-replies-'));
	const desktop = fileURLToPath(new URL('../src/desktop/', import.meta.url));
	try {
		for (const name of await readdir(desktop)) {
			if (name.endsWith('.css') || name === 'index.html')
				await copyFile(join(desktop, name), join(root, name));
		}
		for (const [entry, target] of [
			['./fixtures/room-replies-renderer.ts', 'browser'],
			['./fixtures/room-replies-electron.ts', 'node'],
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
			await Bun.file(join(root, 'room-replies-renderer.mjs')).text(),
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
		const evidence = process.env['ROOM_REPLIES_EVIDENCE'];
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const spawnedAt = performance.now();
		const child = Bun.spawn(
			[
				executable,
				join(root, 'room-replies-electron.mjs'),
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
			const code = await waitForReadyChild(
				child,
				root,
				'room-replies fixture',
				20000,
				45000,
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
			const result = JSON.parse(await Bun.file(join(root, 'result.json')).text()) as {
				views: { view: string; inside: boolean; ring: boolean }[];
			};
			const names = '#350 from fixture';
			expect(result).toMatchObject({
				rows: {
					340: null,
					341: { links: '#345', names: '#345 from You', more: null },
					342: { links: '#346 #347 #348', names: '#346 from fixture', more: null },
					343: { links: '#350 #351 #352 #353 #354', names, more: '+3 more false' },
					350: { links: '#358', names: '#358 from fixture', more: null },
					'343 expanded': {
						links: '#350 #351 #352 #353 #354 #355 #356 #357',
						names,
						more: 'Show first five true',
					},
				},
				fromBottom: 0,
				toggleFocused: true,
				focusKept: '#room-message-355',
				kept: true,
				jumps: ['#355 loaded', '#70 history'],
				falseError: null,
			});
			expect(result.views).toEqual(
				[
					'2250x1309',
					'2560x1440',
					'1920x1200',
					'1440x900',
					'760x600',
					'390x844',
					'360x800',
				].flatMap((size) =>
					['dark', 'light'].map((theme) => ({
						view: `${size} ${theme}`,
						inside: true,
						ring: true,
					})),
				),
			);
		} finally {
			child.kill();
			await child.exited;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 90000);
