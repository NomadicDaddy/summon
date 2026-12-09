import { describe, expect, test } from 'bun:test';

import { failureMessage, stopTree } from '../scripts/radio/window.ts';

// A child that runs a grandchild, so on Windows the tree stop has a tree to end.
const PARENT = [
	process.execPath,
	'-e',
	"Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)']); setInterval(() => {}, 1000);",
];

describe('failureMessage', () => {
	test("a failed launch's aggregate keeps the launch cause first, then the stop error", () => {
		const launch = new Error('Timed out waiting for the window ready receipt.');
		const stop = new Error('The window was stopped, but the window had already exited.');
		const text = failureMessage(
			new AggregateError(
				[launch, stop],
				'The launch failed and the window did not stop cleanly.',
			),
		);
		expect(text).toBe(
			'The launch failed and the window did not stop cleanly.; Timed out waiting for the window ready receipt.; The window was stopped, but the window had already exited.',
		);
	});

	test('plain errors, strings and no failure read as before', () => {
		expect(failureMessage(new Error('x'))).toBe('x');
		expect(failureMessage('y')).toBe('y');
		expect(failureMessage(undefined)).toBeNull();
		expect(failureMessage(42)).toBe('A non-Error failure was thrown.');
	});
});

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
