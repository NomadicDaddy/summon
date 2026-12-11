import { join } from 'node:path';

type Child = Pick<ReturnType<typeof Bun.spawn>, 'exited' | 'exitCode' | 'kill' | 'signalCode'>;

export async function lastOutput(path: string): Promise<string> {
	const file = Bun.file(path);
	if (!(await file.exists())) return 'none';
	const tail = await file.slice(Math.max(0, file.size - 4096)).text();
	return tail.trimEnd().split(/\r?\n/u).at(-1) || 'none';
}

/** Record when the parent first observes readiness during a measured suite run. */
export function recordChildStartup(
	label: string,
	spawnedAt: number,
	readyAt: number,
	startupMs: number,
): void {
	if (process.env.TEST_CHILD_STARTUP_TIMINGS !== '1') return;
	console.info(
		`child startup ${JSON.stringify({ label, elapsedMs: Math.ceil(readyAt - spawnedAt), limitMs: startupMs })}`,
	);
}

/** Bound startup separately from fixture work, and keep evidence if either stalls. */
export async function waitForReadyChild(
	child: Child,
	root: string,
	label: string,
	startupMs: number,
	workMs: number,
	spawnedAt?: number,
): Promise<number> {
	const marker = Bun.file(join(root, 'ready'));
	const started = spawnedAt ?? performance.now();
	let readyAt: number | undefined;
	while (child.exitCode === null && child.signalCode === null) {
		if (readyAt === undefined && (await marker.exists())) {
			readyAt = performance.now();
			if (spawnedAt !== undefined) recordChildStartup(label, spawnedAt, readyAt, startupMs);
		}
		const limit = readyAt === undefined ? startupMs : workMs;
		if (performance.now() - (readyAt ?? started) >= limit) {
			const phase =
				readyAt === undefined ? 'startup before readiness' : 'work after readiness';
			const [progress, stdout, stderr] = await Promise.all(
				['progress.txt', 'stdout.txt', 'stderr.txt'].map((name) =>
					lastOutput(join(root, name)),
				),
			);
			child.kill();
			await child.exited;
			throw new Error(
				`${label} timed out in ${phase} (${limit} ms). Last progress: ${progress}; stdout: ${stdout}; stderr: ${stderr}.`,
			);
		}
		await Bun.sleep(50);
	}
	// A short-lived fixture can write its marker and exit between polls.
	if (readyAt === undefined && spawnedAt !== undefined && (await marker.exists()))
		recordChildStartup(label, spawnedAt, performance.now(), startupMs);
	return child.exited;
}
