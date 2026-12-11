import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { waitForReadyChild } from './fixtures/child-readiness.ts';

test.each([
	{ ready: false, phase: 'startup before readiness' },
	{ ready: true, phase: 'work after readiness' },
])('deadline reports $phase and stops the child', async ({ ready, phase }) => {
	const root = await mkdtemp(join(tmpdir(), 'summon-child-readiness-'));
	try {
		if (ready) await Bun.write(join(root, 'ready'), 'ready');
		await Bun.write(join(root, 'stdout.txt'), 'first line\nlast line\n');
		let killed = false;
		const child = {
			exitCode: null,
			signalCode: null,
			exited: Promise.resolve(143),
			kill: () => {
				killed = true;
			},
		};
		const error: unknown = await waitForReadyChild(child, root, 'fixture', 0, 0).catch(
			(cause: unknown) => cause,
		);
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).toContain(
			`fixture timed out in ${phase} (0 ms). Last progress: none; stdout: last line; stderr: none.`,
		);
		expect(killed).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
