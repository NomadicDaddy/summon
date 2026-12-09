// Runs one script step in the Team Window (plan r9 section 3). Scripts name screens, seats and
// targets; the selectors live only here, as a fixed map. A missing element, or a screen that does
// not open or close, stops the run with the step named.
import type { Cdp, Point } from './cdp.ts';
import type { Screen, Step } from './script.ts';

import { waitFor } from './window.ts';

const SCREENS: Record<Screen, { open: string; close: string; shown: string }> = {
	teamRoom: { open: '#room-toggle', close: '#room-close', shown: '#room' },
	board: { open: '#board-toggle', close: '#board-toggle', shown: '#board' },
	diary: { open: '#diary-toggle', close: '#diary-toggle', shown: '#diary' },
	repos: { open: '#repos-toggle', close: '#repos-toggle', shown: '#repos' },
	schedules: { open: '#schedules-toggle', close: '#schedules-toggle', shown: '#schedules' },
	maintenance: { open: '#maintenance-toggle', close: '#maint-close', shown: '#maintenance' },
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
			for (const [offset, character] of Array.from(step.text).entries()) {
				const due = step.at + offset / step.cps;
				const wait = due - clock();
				if (wait > 0) await Bun.sleep(wait * 1000);
				await cdp.send('Input.insertText', { text: character });
			}
			return { ...record, selector, point };
		}
		case 'send': {
			const point = await clickOn(cdp, SEND, label);
			return { ...record, selector: SEND, point };
		}
		case 'wait':
			return record;
	}
}

/**
 * Stop unless the roster shows exactly the declared seats and none of them is running. `waitMs`
 * gives a freshly loaded window time to fill its roster before a missing seat counts.
 */
export async function checkRoster(cdp: Cdp, seats: readonly string[], waitMs = 0): Promise<void> {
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
	if (await cdp.centre('#roster button.member.running'))
		throw new Error('A seat is running: no session may start in a Summon Radio run.');
}
