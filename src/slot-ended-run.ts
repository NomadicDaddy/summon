import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { ProcessIdentity, Supervision } from './slot-exit-proof.ts';

import { requireExecutable } from './executable.ts';

const execute = promisify(execFile);

/** Longer than every deadline of a start together. */
const START_MS = 5 * 60_000;
const HOUR = 36_000_000_000n;

/** One read-only question; the test harness lets exactly this one through. */
export const runningProcessesQuery = [
	"$ErrorActionPreference = 'Stop'",
	'Get-CimInstance Win32_Process -Property ProcessId, CreationDate | ForEach-Object {',
	'"$($_.ProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() })" }',
].join('\n');

/** Each running process with its creation time; undefined when Windows doesn't tell it. */
export type RunningProcesses = ReadonlyMap<number, bigint | undefined>;

export async function runningProcesses(): Promise<RunningProcesses> {
	// The window runs on Electron's Node, so this can't use Bun.
	const listing = execute(
		requireExecutable('pwsh'),
		['-NoProfile', '-NonInteractive', '-Command', runningProcessesQuery],
		{ windowsHide: true, timeout: 20_000 },
	);
	const { stdout } = await listing;
	const running = new Map<number, bigint | undefined>();
	for (const [, pid, created] of stdout.matchAll(/^(\d+) (\d*)\r?$/gm))
		running.set(Number(pid), created ? BigInt(created) : undefined);
	// A list without the process that asked for it isn't complete, so it proves nothing.
	const asking = listing.child.pid;
	if (asking === undefined || !running.has(asking) || !running.has(process.pid))
		throw new Error('Windows did not list the running processes.');
	return running;
}

/**
 * Whether the recorded process still runs. The list is exact to a microsecond, and an hour that
 * comes twice when the clocks change can shift it; both count as the same process.
 */
function lives({ pid, creationFileTime }: ProcessIdentity, running: RunningProcesses): boolean {
	if (!running.has(pid)) return false;
	const created = running.get(pid);
	if (created === undefined) return true;
	const difference = created - BigInt(creationFileTime);
	return [0n, HOUR, -HOUR].some((shift) => {
		const rest = difference - shift;
		return rest > -10n && rest < 10n;
	});
}

/**
 * Why a run that nobody can report on anymore has ended, or undefined while that isn't certain.
 * Windows ends every program of a run when its supervisor ends, also those too short to have been
 * recorded. Without a recorded root, the program was never allowed to start.
 */
export function endedRunEvidence(
	{ reservedAt, root, supervisor, runner }: Supervision,
	members: readonly ProcessIdentity[],
	running: RunningProcesses,
	now = Date.now(),
): string | undefined {
	if (!root)
		return now - Date.parse(reservedAt) > START_MS
			? 'The run never started: no program was recorded, and the time to start has passed.'
			: undefined;
	if (!supervisor || !runner) return undefined;
	const recorded = [supervisor, runner, root, ...members];
	if (recorded.some((identity) => lives(identity, running))) return undefined;
	return `The supervisor has ended, and Windows ends its run with it. None of the ${recorded.length} recorded processes is left, by number and creation time.`;
}
