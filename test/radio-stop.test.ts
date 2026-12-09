import { describe, expect, test } from 'bun:test';

import { stopTree } from '../scripts/radio/window.ts';

// A child that runs a grandchild, so on Windows the tree stop has a tree to end.
const PARENT = [
	process.execPath,
	'-e',
	"Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)']); setInterval(() => {}, 1000);",
];

describe('stopTree', () => {
	test('ends a running child and resolves', async () => {
		const child = Bun.spawn(PARENT, { stdout: 'ignore', stderr: 'ignore' });
		await Bun.sleep(300);
		await stopTree(child);
		expect(child.exitCode ?? child.signalCode).not.toBeNull();
	});

	test.if(process.platform === 'win32')(
		'refuses to confirm a tree whose parent had already exited',
		async () => {
			const child = Bun.spawn([process.execPath, '-e', '0'], {
				stdout: 'ignore',
				stderr: 'ignore',
			});
			await child.exited;
			let caught: unknown;
			await stopTree(child).catch((error: unknown) => {
				caught = error;
			});
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toContain('had already exited');
		},
	);
});
