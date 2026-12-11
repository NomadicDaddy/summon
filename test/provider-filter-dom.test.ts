import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { waitForReadyChild } from './fixtures/child-readiness.ts';

test('real renderer controls follow CLI checks and preserve per-provider preferences', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-filter-dom-'));
	try {
		for (const [entry, target] of [
			['provider-filter-dom', 'browser'],
			['provider-filter-electron', 'node'],
		] as const) {
			const result = await Bun.build({
				entrypoints: [join(import.meta.dir, 'fixtures', `${entry}.ts`)],
				outdir: root,
				target,
				external: ['electron'],
				naming: '[name].mjs',
			});
			expect(result.success).toBe(true);
		}
		await Bun.write(
			join(root, 'index.html'),
			'<!doctype html><html><body><script type="module" src="provider-filter-dom.mjs"></script></body></html>',
		);
		const electron =
			process.platform === 'win32'
				? join(import.meta.dir, '../node_modules/electron/dist/electron.exe')
				: process.platform === 'darwin'
					? join(
							import.meta.dir,
							'../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
						)
					: join(import.meta.dir, '../node_modules/electron/dist/electron');
		const spawnedAt = performance.now();
		const child = Bun.spawn([electron, join(root, 'provider-filter-electron.mjs'), root], {
			stdout: Bun.file(join(root, 'stdout.txt')),
			stderr: Bun.file(join(root, 'stderr.txt')),
			windowsHide: true,
		});
		const code = await waitForReadyChild(
			child,
			root,
			'Provider filter fixture',
			30000,
			20000,
			spawnedAt,
		);
		const [out, err] = await Promise.all([
			Bun.file(join(root, 'stdout.txt')).text(),
			Bun.file(join(root, 'stderr.txt')).text(),
		]);
		expect({ code, error: code === 0 ? '' : err }).toEqual({ code: 0, error: '' });
		expect(out).toContain('"assertions":25');
		expect(out).toContain('"providers":["claude","codex","grok","kilo"]');
		expect(out).toContain('"presenceAssertions":16');
		expect(out).toContain('"restAssertions":16');
		expect(out).toContain('"menuAssertions":19');
		expect(out).toContain('"runtimeAssertions":34');
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}, 65000);
