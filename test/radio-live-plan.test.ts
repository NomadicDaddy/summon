import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { planLive } from '../scripts/radio/live-plan.ts';
import { parseScript } from '../scripts/radio/script.ts';

const ryan = JSON.parse(
	await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'ryan-2min.json'), 'utf8'),
) as {
	duration: number;
	store: { room: unknown[]; board: { title: string }[] };
	steps: Record<string, unknown>[];
};
const CARD = 'Say "No tasks match." on an empty search';

/** The Ryan script with one step replaced. */
function withStep(index: number, step: Record<string, unknown>): unknown {
	return { ...ryan, steps: ryan.steps.map((entry, at) => (at === index ? step : entry)) };
}
function indexOf(predicate: (step: Record<string, unknown>) => boolean): number {
	const index = ryan.steps.findIndex(predicate);
	if (index < 0) throw new Error('The Ryan script lost a step this test relies on.');
	return index;
}

test('the Ryan script is valid and numbers the Room after its fixture posts', () => {
	const script = parseScript(ryan);
	const plan = planLive(script.store, script.steps);
	const fixtures = ryan.store.room.length;
	expect(plan.events.map((event) => event.id)).toEqual(
		Array.from({ length: 9 }, (_, offset) => fixtures + 1 + offset),
	);
	expect(plan.events[0]).toEqual({
		kind: 'event',
		id: fixtures + 1,
		sender: { kind: 'user', id: 'operator' },
		text: 'Small one for today: when a search finds nothing, the task app just shows a blank list. Can it say "No tasks match." instead?',
		replyTo: null,
	});
	expect(plan.events[1]?.sender).toEqual({ kind: 'agent', id: 'mara' });
	// Phillip's go is answered by the builder who shipped it, not by silence (Phillip #92940).
	expect(plan.events.at(-2)?.text).toBe('Yes, ship it. Thanks, all.');
	expect(plan.events.at(-1)).toMatchObject({
		sender: { kind: 'agent', id: 'dex' },
		replyTo: plan.events.at(-2)?.id,
	});
	expect(plan.events.at(-1)?.text).toStartWith('Shipped as ');
	expect(plan.finalStates[CARD]).toBe('done');
	expect(plan.finalStates['Sort tasks by due date']).toBe('backlog');
	expect(plan.steps.filter((step) => step?.kind === 'move')).toHaveLength(3);
});

test('a post must reply to an earlier id and come from a declared seat', () => {
	const post = indexOf((step) => step.do === 'post');
	const base = ryan.steps[post] ?? {};
	expect(() => parseScript(withStep(post, { ...base, replyTo: 4 }))).toThrow(
		`step ${String(post)} (post): replyTo 4 is not before this post's id 4.`,
	);
	expect(() => parseScript(withStep(post, { ...base, from: 'operator' }))).toThrow(
		"the operator's messages are typed and sent",
	);
	expect(() => parseScript(withStep(post, { ...base, from: 'Nobody' }))).toThrow(
		'"Nobody" is not in store.seats.',
	);
	expect(() => parseScript(withStep(post, { ...base, text: 'Ping @dex' }))).toThrow(
		'text may not contain "@" or "--"',
	);
});

test('a move must name one card and change its state', () => {
	const move = indexOf((step) => step.do === 'move');
	const base = ryan.steps[move] ?? {};
	expect(() => parseScript(withStep(move, { ...base, state: 'ready' }))).toThrow(
		`step ${String(move)} (move): "${CARD}" is already ready.`,
	);
	expect(() => parseScript(withStep(move, { ...base, card: 'No such card' }))).toThrow(
		'no card in store.board is titled "No such card".',
	);
	expect(() => parseScript(withStep(move, { ...base, state: 'archived' }))).toThrow(
		/^step \d+ \(move\): state/,
	);
	const twice = structuredClone(ryan);
	const [first, second] = twice.store.board;
	if (!first || !second) throw new Error('The Ryan script lost a card.');
	second.title = first.title;
	expect(() => parseScript(twice)).toThrow(`store.board has two cards titled "${CARD}".`);
});

test('a send needs text typed since the last send', () => {
	const type = indexOf((step) => step.do === 'type');
	expect(() => parseScript(withStep(type, { at: 3, do: 'wait' }))).toThrow(
		'nothing was typed into the composer since the last send.',
	);
});
