// Opening the Team Room before a stand-in take records (stand-in plan r5.6; Morticia #92749,
// #92761, Roger #92762). A fresh store's Room opens on "No read marker yet."; auto-read then marks
// the newest post after its one-second dwell, and the status can say that marker is "outside
// readable history" until the window's Room cache holds it: a Team Window startup race (take7,
// frames 0 to about 30). So when a take begins by opening a Room that has posts, that step runs
// before the screencast, the player waits for the settled status, and results mark it as run
// before recording rather than as filmed at 0 s.
import type { Cdp } from './cdp.ts';
import type { Script, Step } from './script.ts';

import { type LiveStep, runStep, type StepRecord } from './steps.ts';

/** How long the Room's read status may take to settle before the take stops. */
const SETTLE_MS = 10_000;
/** The settled read status: a known marker with its unread count (room-read-place.ts). */
const SETTLED = /^Read through #\d+ · /;

/**
 * Whether step 0 is opened before recording: `open teamRoom` at 0 s, on a store whose Room has
 * posts. Only then does the window place a marker of its own, by auto-read on that open
 * (room-auto-read.ts); a Room with no posts rightly stays at "No read marker yet." (Roger #92762).
 */
export function opensBeforeRecording(script: Pick<Script, 'steps' | 'store'>): boolean {
	const [first] = script.steps;
	return (
		first?.do === 'open' &&
		first.screen === 'teamRoom' &&
		first.at === 0 &&
		script.store.room.length > 0
	);
}

/** The read status's text from its markup, or '' when it isn't in the page. */
function statusText(markup: string | null): string {
	return (markup ?? '').replace(/<[^>]*>/g, '').trim();
}

/**
 * Run step 0 before the screencast, then wait until the Room's read status reads "Read through
 * #N · …". The page's first "No read marker yet." and the race's "outside readable history" both
 * keep it waiting; a timeout names the last status read.
 */
export async function openBeforeRecording(
	cdp: Cdp,
	step: Step,
	live: LiveStep,
	settleMs = SETTLE_MS,
): Promise<StepRecord> {
	const record = await runStep(cdp, step, 0, 0, () => 0, live);
	const deadline = Date.now() + settleMs;
	for (;;) {
		const last = statusText(await cdp.markup('#room-read-status'));
		if (SETTLED.test(last)) return { ...record, prerecord: true };
		if (Date.now() > deadline)
			throw new Error(
				`step 0 (open): the Room's read status didn't settle in ${String(settleMs / 1000)} s; ` +
					`it read "${last || 'nothing'}".`,
			);
		await Bun.sleep(100);
	}
}
