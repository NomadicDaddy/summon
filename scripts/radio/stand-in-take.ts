// A stand-in take's steps around the player's own (stand-in plan r4, amended by r5): build the
// stand-ins and the window's environment, then after launch untick the sidebar options and start
// each seat, check every row and the window's markup at every step, and at the end find any
// stand-in still running before the run root may go.
import { homedir } from 'node:os';

import type { Cdp } from './cdp.ts';

import { slugFor } from '../../src/store.ts';
import { checkNoPath } from './path-check.ts';
import { type Script, seatStatuses } from './script.ts';
import {
	checkReady,
	hidePreferences,
	pathForms,
	type RowState,
	standInSurvivors,
	startSeats,
} from './sessions.ts';
import {
	buildStandIns,
	launchCheck,
	standInEnv,
	type StandIns,
	windowPath,
} from './stand-in-env.ts';

export interface StandInTake {
	standIns: StandIns;
	statuses: Record<string, string>;
	/** The private paths the window must never show: the run root and this user's home. */
	forms: string[];
	/** For launchWindow: the stand-in environment, checked before the window opens. */
	prepare: (env: Record<string, string>) => Promise<Record<string, string>>;
	/** What results.json records: the preferences, the start, and each step's rows. */
	record: {
		preferences?: Record<string, boolean>;
		start?: Record<string, RowState>;
		steps: Record<string, RowState>[];
		/** Per check, the tooltips holding a private path (sessions.ts `leaks`). */
		pathTitles: number[];
		/** Where the pointer rests from the last start until recording ends. */
		pointer?: { selector: string; x: number; y: number };
	};
}

/**
 * The window's own heading, which carries no tooltip while no seat is selected. The Room is not
 * open yet before recording, so its header can't be used.
 */
const POINTER_REST = '#name-text';

/**
 * Move the pointer, without a click, off the roster: the last start leaves it over a row whose
 * tooltip names a Claude configuration folder (Morticia #92369).
 */
async function restPointer(cdp: Cdp): Promise<{ selector: string; x: number; y: number }> {
	if (!(await cdp.matches(`#name:not([title]) ${POINTER_REST}:not([title])`)))
		throw new Error(`before recording: ${POINTER_REST} is missing or carries a tooltip.`);
	const point = await cdp.centre(POINTER_REST);
	if (!point) throw new Error(`before recording: ${POINTER_REST} is not shown.`);
	await cdp.move(point);
	return { selector: POINTER_REST, ...point };
}

export async function prepareTake(script: Script, runRoot: string): Promise<StandInTake> {
	const statuses = seatStatuses(script.store, slugFor);
	const standIns = await buildStandIns(runRoot, statuses);
	return {
		standIns,
		statuses,
		forms: pathForms([runRoot, homedir()]),
		prepare: async (canary) => {
			const env = await standInEnv(canary, runRoot, windowPath(standIns.bin));
			await launchCheck(env, standIns);
			return env;
		},
		record: { steps: [], pathTitles: [] },
	};
}

/** Before recording: untick the sidebar options, start every seat, and check the markup. */
export async function startTake(
	cdp: Cdp,
	take: StandInTake,
	env: Record<string, string>,
): Promise<void> {
	take.record.preferences = await hidePreferences(cdp);
	take.record.start = await startSeats(cdp, take.statuses, () => launchCheck(env, take.standIns));
	take.record.pointer = await restPointer(cdp);
	take.record.pathTitles.push(await checkNoPath(cdp, take.forms, 'before recording'));
}

/** After each step: every seat Ready with its line, and no private path in the window. */
export async function checkStep(cdp: Cdp, take: StandInTake, label: string): Promise<void> {
	take.record.steps.push(await checkReady(cdp, take.statuses, label));
	take.record.pathTitles.push(await checkNoPath(cdp, take.forms, label));
}

/**
 * After the window's tree is stopped (Morticia #92241 finding 2): a stand-in still running holds
 * its exe, so the run fails naming it and the caller leaves the run root in place.
 */
export function survivorsError(runRoot: string): Error | undefined {
	const pids = standInSurvivors(runRoot);
	return pids.length
		? new Error(
				`A process from the run root is still running (pid ${pids.join(', ')}); ` +
					`the run root ${runRoot} is left in place.`,
			)
		: undefined;
}
