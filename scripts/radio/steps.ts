// Runs one script step in the Team Window (plan r9 section 3). Scripts name screens, seats and
// targets; the selectors live only here, as a fixed map. A missing element, or a screen that does
// not open or close, stops the run with the step named.
import type { Cdp, Point } from './cdp.ts';
import type { EventExpectation, LiveExpectation } from './live-plan.ts';
import type { Screen, Sessions, Step } from './script.ts';

import { confirmSend, liveMove, livePost, type LiveRun } from './live-steps.ts';
import { typingSchedule } from './typing.ts';
import { waitFor } from './window.ts';

const SCREENS: Record<Screen, { open: string; close: string; shown: string }> = {
	teamRoom: { open: '#room-toggle', close: '#room-close', shown: '#room' },
	board: { open: '#board-toggle', close: '#board-toggle', shown: '#board' },
	diary: { open: '#diary-toggle', close: '#diary-toggle', shown: '#diary' },
	repos: { open: '#repos-toggle', close: '#repos-toggle', shown: '#repos' },
	schedules: { open: '#schedules-toggle', close: '#schedules-toggle', shown: '#schedules' },
};
const TARGETS = { composer: '#room-text' } as const;
const SEND = '#room-send';

function seatSelector(slug: string): string {
	return `#roster button.member[data-slug="${slug}"]`;
}

export interface StepRecord {
	index: number;
	do: Step['do'];
	at: number;
	startedAt: number;
	selector?: string;
	point?: Point;
	/** For a send, post or move: whether its item was awaited on an open screen. */
	shown?: boolean;
	/** For a send, post or move: when its write and checks finished, in recording seconds. */
	finishedAt?: number;
	/** Run before the screencast started, so no frame shows it (prerecord.ts). */
	prerecord?: boolean;
}

/** This run's store, and what the static plan expects of this step (live-plan.ts). */
export interface LiveStep {
	run: LiveRun;
	expected: LiveExpectation | undefined;
}

/** Click the centre of a shown element and return where; stop if it is not shown. */
async function clickOn(cdp: Cdp, selector: string, label: string): Promise<Point> {
	const point = await cdp.centre(selector);
	if (!point) throw new Error(`${label}: ${selector} is not shown.`);
	await cdp.click(point);
	return point;
}

async function shown(cdp: Cdp, selector: string, visible: boolean, label: string): Promise<void> {
	await waitFor(`${label} to ${visible ? 'open' : 'close'}`, 3_000, async () =>
		((await cdp.centre(selector)) !== null) === visible ? true : null,
	);
}

/**
 * Perform one step, starting at `startedAt` seconds into the recording. `clock` returns the
 * current recording time, so typing keeps to its characters-per-second schedule.
 */
export async function runStep(
	cdp: Cdp,
	step: Step,
	index: number,
	startedAt: number,
	clock: () => number,
	live: LiveStep,
): Promise<StepRecord> {
	const label = `step ${String(index)} (${step.do})`;
	const record: StepRecord = { index, do: step.do, at: step.at, startedAt };
	switch (step.do) {
		case 'open':
		case 'close': {
			const screen = SCREENS[step.screen];
			const opening = step.do === 'open';
			const visible = (await cdp.centre(screen.shown)) !== null;
			if (visible === opening)
				throw new Error(
					`${label}: ${step.screen} is already ${opening ? 'open' : 'closed'}.`,
				);
			const selector = opening ? screen.open : screen.close;
			const point = await clickOn(cdp, selector, label);
			await shown(cdp, screen.shown, opening, `${label} ${step.screen}`);
			return { ...record, selector, point };
		}
		case 'select': {
			const selector = seatSelector(step.seat.toLowerCase());
			const point = await clickOn(cdp, selector, label);
			await shown(cdp, `${selector}[aria-current="true"]`, true, `${label} ${step.seat}`);
			return { ...record, selector, point };
		}
		case 'type': {
			const selector = TARGETS[step.target];
			const point = await clickOn(cdp, selector, label);
			const schedule = typingSchedule(step.text, step.cps);
			for (const [index, character] of Array.from(step.text).entries()) {
				const due = step.at + (schedule[index] ?? 0);
				const wait = due - clock();
				if (wait > 0) await Bun.sleep(wait * 1000);
				await cdp.send('Input.insertText', { text: character });
			}
			return { ...record, selector, point };
		}
		case 'send': {
			const point = await clickOn(cdp, SEND, label);
			const { shown } = await confirmSend(cdp, live.run, eventExpected(live, label), label);
			return { ...record, selector: SEND, point, shown, finishedAt: clock() };
		}
		case 'wait':
			return record;
		case 'post': {
			const { from, text, replyTo } = step;
			const expected = eventExpected(live, label);
			const { shown } = await livePost(
				cdp,
				live.run,
				{ from, text, replyTo },
				expected,
				label,
			);
			return { ...record, shown, finishedAt: clock() };
		}
		case 'move': {
			if (live.expected?.kind !== 'move') throw new Error(`${label}: no planned move.`);
			const { shown } = await liveMove(cdp, live.run, live.expected, label);
			return { ...record, shown, finishedAt: clock() };
		}
	}
}

function eventExpected(live: LiveStep, label: string): EventExpectation {
	if (live.expected?.kind !== 'event') throw new Error(`${label}: no planned Room event.`);
	return live.expected;
}

/**
 * Stop unless the roster shows exactly the declared seats and, in a hibernated take, none of them
 * is running. A stand-in take's seats run on purpose; its Ready check is sessions.ts's checkReady.
 * `waitMs` gives a freshly loaded window time to fill its roster before a missing seat counts.
 */
export async function checkRoster(
	cdp: Cdp,
	seats: readonly string[],
	waitMs = 0,
	sessions: Sessions = 'hibernated',
): Promise<void> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const missing: string[] = [];
		for (const slug of seats) if (!(await cdp.centre(seatSelector(slug)))) missing.push(slug);
		if (!missing.length) break;
		if (Date.now() >= deadline)
			throw new Error(`The roster does not show seat ${missing.join(', ')}.`);
		await Bun.sleep(100);
	}
	const others = seats.map((slug) => `:not([data-slug="${slug}"])`).join('');
	if (await cdp.centre(`#roster button.member${others}`))
		throw new Error('The roster shows a seat the script did not declare.');
	if (sessions === 'hibernated' && (await cdp.centre('#roster button.member.running')))
		throw new Error('A seat is running: no session may start in a hibernated Radio take.');
}
