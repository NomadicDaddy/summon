import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';

import { requireExecutable } from './executable.ts';

const execute = promisify(execFile);
// Read inside the admission locks, whose other users give up after about five seconds.
const SNAPSHOT_TIMEOUT_MS = 3_000;
// A start this close before the admission may belong to either side of it.
const UNCERTAIN_START_MS = 1_000;

const processRow = z.object({
	pid: z.number().int().nonnegative(),
	ppid: z.number().int().nonnegative(),
	started: z.number().int().nullable(),
});
const processList = z.object({ count: z.number().int(), rows: z.array(processRow) });
export type ProcessRow = z.infer<typeof processRow>;
/** `unverified` means Windows could not show whether the hook's checks have exited. */
export type InterruptedHook = 'running' | 'unverified';
interface HookShell {
	id: string;
	pid: number;
	beganAt: number;
}

async function windowsProcesses(): Promise<unknown> {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		'$found = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)',
		'$rows = @($found | ForEach-Object { [pscustomobject]@{ pid = [long]$_.ProcessId; ppid = [long]$_.ParentProcessId; started = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } else { $null } } })',
		'[pscustomobject]@{ count = $found.Count; rows = $rows } | ConvertTo-Json -Compress -Depth 3',
	].join('; ');
	const { stdout } = await execute(
		requireExecutable('pwsh'),
		['-NoProfile', '-NonInteractive', '-Command', script],
		{ windowsHide: true, timeout: SNAPSHOT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
	);
	return JSON.parse(stdout) as unknown;
}

/** Undefined unless the list is whole: every row read, this process among them. */
async function readProcesses(snapshot: () => Promise<unknown>): Promise<ProcessRow[] | undefined> {
	const list = processList.safeParse(await snapshot().catch(() => undefined));
	if (!list.success || list.data.rows.length !== list.data.count) return undefined;
	return list.data.rows.some((row) => row.pid === process.pid) ? list.data.rows : undefined;
}

function hookState(hook: HookShell, rows: ProcessRow[]): InterruptedHook | undefined {
	let uncertain = false;
	for (const child of rows) {
		if (child.ppid !== hook.pid) continue;
		if (child.started !== null && child.started >= hook.beganAt) return 'running';
		uncertain ||= child.started === null || child.started >= hook.beganAt - UNCERTAIN_START_MS;
	}
	return uncertain ? 'unverified' : undefined;
}

/**
 * The hooks that may still have checks running after their recorded shell is gone, as when it was
 * killed. Windows keeps a process's parent number after the parent exits, so what the shell started
 * is still listed under it. A check is found through the process the shell started for it: once
 * that one has exited too, nothing links the check to the hook. Windows only.
 */
export async function interruptedHooks(
	hooks: readonly HookShell[],
	{
		platform = process.platform,
		snapshot = windowsProcesses,
	}: { platform?: NodeJS.Platform; snapshot?: () => Promise<unknown> } = {},
): Promise<Map<string, InterruptedHook>> {
	const states = new Map<string, InterruptedHook>();
	if (platform !== 'win32' || !hooks.length) return states;
	const rows = await readProcesses(snapshot);
	for (const hook of hooks) {
		const state = rows ? hookState(hook, rows) : 'unverified';
		if (state) states.set(hook.id, state);
	}
	return states;
}
