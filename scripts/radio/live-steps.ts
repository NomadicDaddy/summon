// The player's side of Summon Radio's live steps (live-steps plan r3, sections 3c to 4). Each write
// runs in the store-write child; every result is checked exactly against the static plan, and the
// rendered item itself is awaited when its screen is open. The final readback compares the whole
// store with the fixtures plus the plan.
import { join } from 'node:path';

import type { Cdp } from './cdp.ts';
import type { StoreFiles } from './fixtures.ts';
import type { EventExpectation, LivePlan, MoveExpectation } from './live-plan.ts';

import { storeEnv } from './store-check.ts';
import { waitFor } from './window.ts';

const writer = join(import.meta.dir, 'store-write.ts');
const SHOWN_MS = 3_000;

/** Where this run's store, run root and canary home are. */
export interface LiveRun {
	runRoot: string;
	store: string;
	home: string;
}

interface StoredEvent {
	id: number;
	sender: { kind: string; id: string };
	text: string;
	replyTo: number | null;
}
interface StoredCard {
	id: string;
	title: string;
	state: string;
	revision: number;
	archived: boolean;
}
export interface ReadBack {
	events: StoredEvent[];
	cards: StoredCard[];
	integrations: string[];
}

/** Run one store-write action in the child and return its printed result. */
async function storeWrite(run: LiveRun, action: object): Promise<unknown> {
	const child = Bun.spawn(
		[
			process.execPath,
			writer,
			'--run-root',
			run.runRoot,
			'--store',
			run.store,
			JSON.stringify(action),
		],
		{ env: storeEnv(run.store, run.home), stdout: 'pipe', stderr: 'pipe' },
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0)
		throw new Error(
			`store-write exited ${String(code)}: ${stderr.trim().split('\n').at(-1) ?? ''}`,
		);
	return JSON.parse(stdout) as unknown;
}

/** Throw naming the first field of a stored event that differs from what the plan expects. */
function checkEvent(label: string, actual: StoredEvent, expected: EventExpectation): void {
	const fields: [string, unknown, unknown][] = [
		['id', actual.id, expected.id],
		['sender', JSON.stringify(actual.sender), JSON.stringify(expected.sender)],
		['text', actual.text, expected.text],
		['replyTo', actual.replyTo, expected.replyTo],
	];
	for (const [field, got, want] of fields)
		if (got !== want)
			throw new Error(
				`${label}: event ${field} is ${JSON.stringify(got)}, not ${JSON.stringify(want)}.`,
			);
}

/** Wait for a rendered item when its screen is open; return whether the screen was open. */
async function awaitShown(cdp: Cdp, screen: string, item: string, label: string): Promise<boolean> {
	if ((await cdp.centre(screen)) === null) return false;
	await waitFor(`${label} to show ${item}`, SHOWN_MS, async () =>
		(await cdp.centre(item)) ? true : null,
	);
	return true;
}

/** A Room message as rendered (room-message.ts). */
function roomItem(id: number): string {
	return `#room [data-room-id="${String(id)}"]`;
}

export async function readBack(run: LiveRun): Promise<ReadBack> {
	return (await storeWrite(run, { do: 'read' })) as ReadBack;
}

/** A post step: write it, check the event exactly, and wait for it in the open Room. */
export async function livePost(
	cdp: Cdp,
	run: LiveRun,
	action: { from: string; text: string; replyTo: number | null },
	expected: EventExpectation,
	label: string,
): Promise<{ shown: boolean }> {
	const { event } = (await storeWrite(run, { do: 'post', ...action })) as { event: StoredEvent };
	checkEvent(label, event, expected);
	return { shown: await awaitShown(cdp, '#room', roomItem(expected.id), label) };
}

/** After a send click: read back until its event lands, check it exactly, and wait for it. */
export async function confirmSend(
	cdp: Cdp,
	run: LiveRun,
	expected: EventExpectation,
	label: string,
): Promise<{ shown: boolean }> {
	const event = await waitFor(
		`${label} to store event ${String(expected.id)}`,
		SHOWN_MS,
		async () => (await readBack(run)).events.find((entry) => entry.id === expected.id) ?? null,
	);
	checkEvent(label, event, expected);
	return { shown: await awaitShown(cdp, '#room', roomItem(expected.id), label) };
}

/** A move step: write it, check its state and revision, and wait for it in the open Board. */
export async function liveMove(
	cdp: Cdp,
	run: LiveRun,
	expected: MoveExpectation,
	label: string,
): Promise<{ shown: boolean }> {
	const { card } = (await storeWrite(run, {
		do: 'move',
		card: expected.card,
		state: expected.state,
	})) as { card: { id: string; state: string; revision: number; before: number } };
	if (card.state !== expected.state || card.revision !== card.before + 1)
		throw new Error(
			`${label}: the card is ${card.state} at revision ${String(card.revision)}, ` +
				`not ${expected.state} at ${String(card.before + 1)}.`,
		);
	const item = `.board-lane[data-state="${expected.state}"] .board-card[data-id="${card.id}"]`;
	return { shown: await awaitShown(cdp, '#board', item, label) };
}

/** The fixture events and card ids exactly as engine-setup wrote them. */
export function fixtureOf(files: StoreFiles['files']): { events: unknown[]; cardIds: string[] } {
	const text = (path: string): string => {
		const file = files.find((entry) => entry.path === path);
		if (!file) throw new Error(`The fixtures have no ${path}.`);
		return file.text;
	};
	const board = JSON.parse(text('board/state.json')) as { items: { id: string }[] };
	return {
		events: JSON.parse(text('room/events.json')) as unknown[],
		cardIds: board.items.map((item) => item.id),
	};
}

/**
 * The final readback (plan r3 section 4): fixture events byte-equal, every later event exactly as
 * planned with none missing or extra, the fixture cards and no others, each in its final state,
 * and integrations/ still empty.
 */
export function checkFinal(
	read: ReadBack,
	fixtureEvents: readonly unknown[],
	fixtureCardIds: readonly string[],
	plan: LivePlan,
): void {
	const count = fixtureEvents.length + plan.events.length;
	if (read.events.length !== count)
		throw new Error(
			`The Room holds ${String(read.events.length)} events, not ${String(count)}.`,
		);
	for (const [index, fixture] of fixtureEvents.entries())
		if (JSON.stringify(read.events[index]) !== JSON.stringify(fixture))
			throw new Error(`Fixture event ${String(index + 1)} changed during the run.`);
	for (const [index, expected] of plan.events.entries()) {
		const actual = read.events[fixtureEvents.length + index];
		if (!actual) throw new Error(`Event ${String(expected.id)} is missing.`);
		checkEvent('final readback', actual, expected);
	}
	const ids = read.cards.map((card) => card.id).sort();
	if (JSON.stringify(ids) !== JSON.stringify([...fixtureCardIds].sort()))
		throw new Error('The board holds a card the fixtures did not write, or has lost one.');
	for (const card of read.cards)
		if (card.state !== plan.finalStates[card.title])
			throw new Error(
				`"${card.title}" ends ${card.state}, not ${String(plan.finalStates[card.title])}.`,
			);
	if (read.integrations.length)
		throw new Error(`integrations/ is not empty: ${read.integrations.join(', ')}.`);
}
