/**
 * Warns before a run that it is projected to be slow (record
 * gate-warns-when-a-run-is-projected-to-be-slow).
 *
 * An agent's tool call is cut off after about ten minutes, and a gate cut off there has to be run
 * again. So before the first step, and before the run writes its started entry, the runner adds up
 * each selected step's time when it last passed in this mode, as the result file carries it
 * (`lastPassMs`, result-file.ts), and warns when the total passes `warnProjectedSeconds` in
 * smokestack.json: 540 by default, null for never. With no usable entry of the mode there is
 * nothing to project from, and nothing is said. The preflight is left out: it has already run, and
 * no time is recorded for it (Roger #105019).
 *
 * It is a projection, not a promise. The total is first taken as if no step replays, which reads
 * only the result file. Only when that ceiling passes the threshold are the cacheable steps with
 * a recorded time asked whether they would replay, as `--cache-status` asks, and a replay counts
 * as 0. That question hashes inputs, which on a warm cache costs seconds, so a run that cannot
 * reach the threshold never pays it. An earlier step (a formatter, say) can still change what a
 * later one reads, so a step called a replay here may run: the step loop asks again for itself. A
 * step with no recorded time counts as 0, and the warning says how many there were. Nothing here
 * changes the run, its result or its exit code: a projection that cannot be made says so, and
 * the run goes on.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { CacheSession } from './cache.ts';
import type { Step } from './config.ts';
import type { Mode } from './gate.ts';

import { fail } from './config-read.ts';
import { readPassTimes } from './result-file.ts';

/** The threshold when smokestack.json names none: a ten-minute tool call, less a margin. */
const DEFAULT_WARN_SECONDS = 540;

/** How many of the slowest steps the warning names. */
const SLOWEST_NAMED = 3;

/** `warnProjectedSeconds` in smokestack.json: absent is the default, null is never. */
export function parseWarnProjected(raw: unknown): null | number {
	if (raw === undefined) return DEFAULT_WARN_SECONDS;
	if (raw === null) return null;
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
		fail('warnProjectedSeconds must be a positive number of seconds, or null for never.');
	}
	return raw;
}

export interface ProjectionInput {
	cache: CacheSession | null;
	mode: Mode;
	root: string;
	/** The steps that will run here, in order: the selected ones less `onlyIn` skips. */
	steps: readonly Step[];
	/** Null: never warn. */
	warnSeconds: null | number;
}

function sum(times: ReadonlyMap<string, number>): number {
	let total = 0;
	for (const ms of times.values()) total += ms;
	return total;
}

/** Sets each step the cache would replay to 0. Only a cacheable step with a time is asked. */
async function dropReplays(input: ProjectionInput, times: Map<string, number>): Promise<void> {
	const { cache } = input;
	if (cache === null) return;
	for (const step of input.steps) {
		if (step.cache === null || step.cache.state === 'uncacheable') continue;
		if ((times.get(step.name) ?? 0) <= 0) continue;
		const assessed = await cache.assess(step, { statusOnly: true });
		if (assessed.replay) times.set(step.name, 0);
	}
}

function secondsText(ms: number): string {
	return `${Math.round(ms / 1000)} s`;
}

/** Prints the warning when the run projects past its threshold. Never throws. */
export async function warnIfSlow(input: ProjectionInput): Promise<void> {
	const { warnSeconds } = input;
	if (warnSeconds === null) return;
	const recorded = input.mode === 'fast' ? 'fast' : 'full';
	const passed = readPassTimes(input.root, recorded);
	if (passed === null) return;
	const times = new Map<string, number>();
	let unknown = 0;
	for (const { name } of input.steps) {
		const ms = passed.get(name);
		if (ms === undefined) unknown += 1;
		times.set(name, ms ?? 0);
	}
	// The ceiling: every step as it last ran. At or under the threshold, nothing is hashed.
	const limitMs = warnSeconds * 1000;
	if (sum(times) <= limitMs) return;
	try {
		await dropReplays(input, times);
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		console.info(`smokestack: no slow-run projection for this ${recorded} run (${why})`);
		return;
	}
	const total = sum(times);
	if (total <= limitMs) return;
	const slowest = [...times.entries()]
		.filter(([, ms]) => ms > 0)
		.sort((a, b) => b[1] - a[1])
		.slice(0, SLOWEST_NAMED)
		.map(([name, ms]) => `${name} ${secondsText(ms)}`);
	const none = unknown === 0 ? '' : ` ${unknown} step(s) have no recorded time and count as 0.`;
	console.error(
		`[WARN] this ${recorded} run projects to ${secondsText(total)} from the last ${recorded} ` +
			`run's step times, past ${warnSeconds} s. Slowest: ${slowest.join(', ')}.${none}`,
	);
}
