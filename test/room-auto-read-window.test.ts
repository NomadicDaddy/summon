import { expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitForReadyChild } from './fixtures/child-readiness.ts';
import { unexpectedChromiumStderr } from './fixtures/chromium-stderr.ts';

// Reading moves the Room read marker (Phillip #46659, amended #51167 on #51137): one second fully
// on screen while the Room is open and the Window attends; an unbroken run only; the bottom of the
// live Room reads everything; never backwards. The operator's own post on a caught-up Room is read
// at once (Phillip #52435, Yes #52441). The fixture throws on the first case that fails.
test('Room reading advances the read marker under its stated conditions', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-room-auto-read-'));
	const removeFixture = () =>
		rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	const desktop = fileURLToPath(new URL('../src/desktop/', import.meta.url));
	try {
		for (const name of await readdir(desktop)) {
			if (name.endsWith('.css') || name === 'index.html')
				await copyFile(join(desktop, name), join(root, name));
		}
		for (const [entry, target] of [
			['./fixtures/room-auto-read-renderer.ts', 'browser'],
			['./fixtures/room-auto-read-electron.ts', 'node'],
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
			await Bun.file(join(root, 'room-auto-read-renderer.mjs')).text(),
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
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const spawnFixture = (output: string, args: readonly string[] = []) =>
			Bun.spawn([executable, join(root, 'room-auto-read-electron.mjs'), output, ...args], {
				env,
				stdout: Bun.file(join(output, 'stdout.txt')),
				stderr: Bun.file(join(output, 'stderr.txt')),
				windowsHide: true,
			});
		const spawnedAt = performance.now();
		const child = spawnFixture(root);
		try {
			const code = await waitForReadyChild(
				child,
				root,
				'Room auto-read fixture',
				30000,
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
			const progress = await readFile(join(root, 'progress.txt'), 'utf8');
			console.info(`Room auto-read work phases:\n${progress.trimEnd()}`);
			const steps = JSON.parse(await Bun.file(join(root, 'result.json')).text()) as {
				closed: number;
				unfocused: number;
				fastScroll: number;
				bottom: { marker: number; badge: string };
				scrolledUp: { posted: number; marker: number };
				reached: number;
				neverBack: number;
				ownPost: { ownPost: number; peerPost: number; ownBehind: number; marker: number };
				ownPair: { firstOwn: number; secondOwn: number; marker: number };
				teamSwitch: { switchedOwn: number; otherPlace: string | null; marker: number };
				queuedSwitch: { queuedFirst: number; queuedSecond: number; otherMarker: number };
				noMarker: { firstLoaded: number; marker: number | null };
				noMarkerBottom: number;
			};
			expect(steps.closed).toBe(100);
			expect(steps.unfocused).toBe(100);
			expect(steps.fastScroll).toBe(100);
			expect(steps.bottom).toEqual({ marker: 450, badge: '' });
			expect(steps.scrolledUp).toEqual({ posted: 451, marker: 450 });
			expect(steps.reached).toBe(451);
			expect(steps.neverBack).toBe(451);
			expect(steps.ownPost).toEqual({
				ownPost: 452,
				peerPost: 453,
				ownBehind: 454,
				marker: 452,
			});
			expect(steps.ownPair).toEqual({ firstOwn: 455, secondOwn: 456, marker: 456 });
			expect(steps.teamSwitch).toEqual({ switchedOwn: 457, otherPlace: null, marker: 456 });
			expect(steps.queuedSwitch).toEqual({
				queuedFirst: 458,
				queuedSecond: 459,
				otherMarker: 458,
			});
			expect(steps.noMarker.firstLoaded).toBeGreaterThan(1);
			expect(steps.noMarker.marker).toBeNull();
			expect(steps.noMarkerBottom).toBe(450);
		} finally {
			child.kill();
			await child.exited;
		}
		const stallRoot = join(root, 'stall');
		await mkdir(stallRoot);
		const stallStarted = performance.now();
		const stalled = spawnFixture(stallRoot, [root, '--stall-after-ready']);
		try {
			const failure: unknown = await waitForReadyChild(
				stalled,
				stallRoot,
				'Room auto-read stall',
				30_000,
				1_000,
				stallStarted,
			).catch((cause: unknown) => cause);
			expect(failure).toBeInstanceOf(Error);
			expect(String(failure)).toMatch(
				/work after readiness .*Last progress: \d+ ms controlled stall/u,
			);
			expect(stalled.exitCode !== null || stalled.signalCode !== null).toBe(true);
		} finally {
			stalled.kill();
			await stalled.exited;
		}
	} catch (cause) {
		await removeFixture().catch((error: unknown) => {
			console.error('Room auto-read fixture cleanup also failed:', error);
		});
		throw cause;
	}
	await removeFixture();
}, 120_000);
