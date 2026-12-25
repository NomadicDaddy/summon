import { randomUUID } from 'node:crypto';
import { resolve, win32 } from 'node:path';
import { z } from 'zod';

import { withActiveSeatWrite } from './agent-activity.ts';
import { cleanupLocation } from './cleanup-path.ts';
import { inspectCleanupRegistry } from './cleanup-registry.ts';
import { requireExecutable } from './executable.ts';
import { currentAgent } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { applicationRoot } from './runtime-paths.ts';
import { workerJsonLines } from './scratch-retention.ts';
import { loadAgent, storageRoot } from './store.ts';

const script = resolve(applicationRoot, 'scripts/scratch-cleanup-preflight.ps1');
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const held = z.strictObject({
	state: z.literal('held'),
	digest,
	entries: z.int().nonnegative(),
});
const finished = z.strictObject({ state: z.literal('finished'), digest, success: z.boolean() });

export async function cleanupCommand(args: string[]): Promise<void> {
	if (args.length !== 1 || !args[0]) throw new Error('Usage: summon --cleanup <path>');
	if (process.platform !== 'win32') throw new Error('Guarded cleanup requires Windows.');
	const seat = currentAgent();
	if (!(await loadAgent(seat))) throw new Error('Guarded cleanup requires a registered seat.');
	const location = cleanupLocation(args[0], seat, win32.join(storageRoot(), 'scratch'));
	await inspectCleanupRegistry(location);

	const manifestDirectory = runtimePath(seat);
	const runId = randomUUID();
	const manifest = win32.join(
		manifestDirectory,
		'cleanup-' + runId.replaceAll('-', '') + '.jsonl',
	);
	const child = Bun.spawn({
		cmd: [
			requireExecutable('pwsh'),
			'-NoLogo',
			'-NoProfile',
			'-NonInteractive',
			'-File',
			script,
		],
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
		windowsHide: true,
	});
	const stderr = new Response(child.stderr).text();
	const lines = workerJsonLines(child.stdout);
	const deadline = setTimeout(() => child.kill(), 120_000);
	const phase = { authorized: false };
	try {
		// Force ASCII for the worker's Windows console pipe while preserving UTF-16 code units.
		const request = JSON.stringify({
			target: location.target,
			ownedRoot: location.ownedRoot,
			manifestDirectory,
			runId,
			seat,
		});
		const ascii = request.replace(
			/[^ -~]/g,
			(unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'),
		);
		await child.stdin.write(ascii + '\n');
		await child.stdin.flush();
		const ready = held.safeParse(await lines.next());
		if (!ready.success) {
			await child.exited;
			throw new Error(
				(await stderr).trim().slice(0, 500) || 'Cleanup preflight was refused.',
			);
		}

		await withActiveSeatWrite(async () => {
			if (!(await loadAgent(seat)))
				throw new Error('The cleanup seat is no longer registered.');
			await inspectCleanupRegistry(location);
			phase.authorized = true;
			await child.stdin.write('validate ' + ready.data.digest + '\n');
			await child.stdin.flush();
			const result = finished.safeParse(await lines.next());
			const exit = await child.exited;
			if (
				!result.success ||
				result.data.digest !== ready.data.digest ||
				exit !== (result.data.success ? 0 : 2)
			)
				throw new Error(
					'Cleanup worker stopped before reporting. Expected manifest: ' + manifest,
				);
			if (!result.data.success)
				throw new Error('Cleanup stopped. See the recorded reason in ' + manifest);
			console.log('Cleanup complete. Manifest: ' + manifest);
		});
	} catch (error: unknown) {
		if (phase.authorized && !(error instanceof Error && error.message.includes(manifest)))
			throw new Error('Cleanup result is incomplete. Expected manifest: ' + manifest, {
				cause: error,
			});
		throw error;
	} finally {
		clearTimeout(deadline);
		if (child.exitCode === null) child.kill();
		await child.exited;
		await stderr;
		lines.release();
	}
}
