// What a script's live steps will leave in the store (live-steps plan r3, section 2). The Room is
// numbered statically: fixture posts are 1..n, then each send and each post takes the next id in
// step order. Pure: the player checks every write against these expectations, and the final
// readback checks the whole store against them.
import type { BoardItem } from '../../src/board-model.ts';
import type { LocalEvent } from '../../src/local-room.ts';
import type { Step, StoreSpec } from './script.ts';

type BoardState = BoardItem['state'];

/** One Room event a send or post step must produce, exactly. */
export interface EventExpectation {
	kind: 'event';
	id: number;
	sender: LocalEvent['sender'];
	text: string;
	replyTo: number | null;
}
/** The state a move step must leave its card in. */
export interface MoveExpectation {
	kind: 'move';
	card: string;
	state: BoardState;
}
export type LiveExpectation = EventExpectation | MoveExpectation;

export interface LivePlan {
	/** Indexed like the script's steps; undefined for steps that write nothing. */
	steps: (LiveExpectation | undefined)[];
	/** Every send and post event, in id order. */
	events: EventExpectation[];
	/** Each card's state when the script ends, by title. */
	finalStates: Record<string, BoardState>;
}

function stepLabel(index: number, step: Step): string {
	return `step ${String(index)} (${step.do})`;
}

/** Card states by title; a title that appears twice is refused, since a move names one card. */
function cardStates(store: StoreSpec): Map<string, BoardState> {
	const states = new Map<string, BoardState>();
	for (const card of store.board) {
		if (states.has(card.title))
			throw new Error(`store.board has two cards titled "${card.title}".`);
		states.set(card.title, card.state);
	}
	return states;
}

/** Number the Room and track card states through the steps; throw naming the step at fault. */
export function planLive(store: StoreSpec, steps: readonly Step[]): LivePlan {
	const seats = new Set(store.seats.map((seat) => seat.name.toLowerCase()));
	const states = cardStates(store);
	const plan: LivePlan = { steps: [], events: [], finalStates: {} };
	let last = store.room.length;
	let typed: string | undefined;
	for (const [index, step] of steps.entries()) {
		const label = stepLabel(index, step);
		let expectation: LiveExpectation | undefined;
		if (step.do === 'type') typed = step.text;
		else if (step.do === 'send') {
			if (typed === undefined)
				throw new Error(
					`${label}: nothing was typed into the composer since the last send.`,
				);
			last += 1;
			expectation = {
				kind: 'event',
				id: last,
				sender: { kind: 'user', id: 'operator' },
				text: typed.trim(),
				replyTo: null,
			};
			typed = undefined;
		} else if (step.do === 'post') {
			const slug = step.from.toLowerCase();
			if (slug === 'operator')
				throw new Error(
					`${label}: the operator's messages are typed and sent, not posted.`,
				);
			if (!seats.has(slug))
				throw new Error(`${label}: "${step.from}" is not in store.seats.`);
			last += 1;
			if (step.replyTo !== null && step.replyTo >= last)
				throw new Error(
					`${label}: replyTo ${String(step.replyTo)} is not before this post's id ${String(last)}.`,
				);
			expectation = {
				kind: 'event',
				id: last,
				sender: { kind: 'agent', id: slug },
				text: step.text.trim(),
				replyTo: step.replyTo,
			};
		} else if (step.do === 'move') {
			const current = states.get(step.card);
			if (current === undefined)
				throw new Error(`${label}: no card in store.board is titled "${step.card}".`);
			if (current === step.state)
				throw new Error(`${label}: "${step.card}" is already ${step.state}.`);
			states.set(step.card, step.state);
			expectation = { kind: 'move', card: step.card, state: step.state };
		}
		if (expectation?.kind === 'event') plan.events.push(expectation);
		plan.steps.push(expectation);
	}
	plan.finalStates = Object.fromEntries(states);
	return plan;
}
