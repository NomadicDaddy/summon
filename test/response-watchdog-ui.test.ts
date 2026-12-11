import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitForReadyChild } from './fixtures/child-readiness.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

test('isolated Chromium alert preserves focus, shows bounds, and never selects provider input', async () => {
	const fixture = await mailHarness();
	try {
		for (const [name, target] of [
			['response-watchdog-renderer', 'browser'],
			['response-watchdog-electron', 'node'],
		] as const) {
			const built = await Bun.build({
				entrypoints: [fileURLToPath(new URL(`./fixtures/${name}.ts`, import.meta.url))],
				outdir: fixture.root,
				target,
				naming: '[name].mjs',
				external: ['electron'],
			});
			expect(built.success).toBe(true);
		}
		const css = await readFile(
			new URL('../src/desktop/response-watchdog.css', import.meta.url),
			'utf8',
		);
		await writeFile(
			join(fixture.root, 'watchdog.html'),
			`<html><head><style>body{width:252px;--warn-fill-text:#865600}${css}</style></head><body><script type="module" src="response-watchdog-renderer.mjs"></script></body></html>`,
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
			[executable, join(fixture.root, 'response-watchdog-electron.mjs'), fixture.root],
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
				'Watchdog UI fixture',
				30000,
				10000,
				spawnedAt,
			);
			const [out, error] = await Promise.all([
				Bun.file(join(fixture.root, 'stdout.txt')).text(),
				Bun.file(join(fixture.root, 'stderr.txt')).text(),
			]);
			expect({ code, error: code ? error : '' }).toEqual({ code: 0, error: '' });
			expect(out).toContain('WATCHDOG_UI_PASS');
		} finally {
			child.kill();
			await child.exited;
		}
	} finally {
		await fixture.dispose();
	}
}, 60000);
