// The player's exact checks (record summon-radio-live-steps criterion 6): a final readback that
// matches the plan passes, and a mismatched id, sender, text or replyTo, a missing or extra event,
// a changed fixture, a card in the wrong state or an unknown card, or anything in integrations/
// fails it with the field named.
import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { planLive } from '../scripts/radio/live-plan.ts';
import { checkFinal, type ReadBack } from '../scripts/radio/live-steps.ts';
import { parseScript } from '../scripts/radio/script.ts';

const script = parseScript(
	JSON.parse(
		await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'ryan-2min.json'), 'utf8'),
	) as unknown,
);
const plan = planLive(script.store, script.steps);
const fixtures = script.store.room.map((post, index) => ({
	id: index + 1,
	sender: { kind: 'agent', id: post.from.toLowerCase() },
	text: post.text,
	replyTo: post.replyTo,
}));
const titles = script.store.board.map((card) => card.title);

/** A readback exactly as the plan expects it. */
function matching(): ReadBack {
	return {
		events: [
			...fixtures.map((event) => ({ ...event })),
			...plan.events.map(({ id, sender, text, replyTo }) => ({
				id,
				sender: { ...sender },
				text,
				replyTo,
			})),
		],
		cards: titles.map((title, index) => ({
			id: `card-${String(index)}`,
			title,
			state: plan.finalStates[title] ?? 'backlog',
			revision: 1,
			archived: false,
		})),
		integrations: [],
	};
}
const cardIds = titles.map((_, index) => `card-${String(index)}`);

function check(read: ReadBack): void {
	checkFinal(read, fixtures, cardIds, plan);
}
/** The first planned event in the readback, to change one field of. */
function firstLive(read: ReadBack): ReadBack['events'][number] {
	const event = read.events[fixtures.length];
	if (!event) throw new Error('The readback lost its first live event.');
	return event;
}

test('a readback that matches the plan passes', () => {
	expect(() => {
		check(matching());
	}).not.toThrow();
});

test('a mismatched id, sender, text or replyTo fails with the field named', () => {
	const id = plan.events[0]?.id ?? 0;
	const changes: [string, (event: ReadBack['events'][number]) => void, string][] = [
		[
			'id',
			(event) => (event.id = id + 50),
			`event id is ${String(id + 50)}, not ${String(id)}`,
		],
		['sender', (event) => (event.sender = { kind: 'agent', id: 'mara' }), 'event sender is'],
		['text', (event) => (event.text = 'Something else.'), 'event text is "Something else."'],
		['replyTo', (event) => (event.replyTo = 1), 'event replyTo is 1, not null'],
	];
	for (const [field, change, message] of changes) {
		const read = matching();
		change(firstLive(read));
		expect(() => {
			check(read);
		}, field).toThrow(message);
	}
});

test('a missing or extra event, or a changed fixture, fails', () => {
	const missing = matching();
	missing.events.pop();
	expect(() => {
		check(missing);
	}).toThrow('The Room holds 10 events, not 11.');
	const extra = matching();
	extra.events.push({ ...firstLive(extra), id: 99 });
	expect(() => {
		check(extra);
	}).toThrow('The Room holds 12 events, not 11.');
	const changed = matching();
	const [first] = changed.events;
	if (!first) throw new Error('The readback lost its fixtures.');
	first.text = 'Edited.';
	expect(() => {
		check(changed);
	}).toThrow('Fixture event 1 changed during the run.');
});

test('a card in the wrong state, an unknown card or a file in integrations/ fails', () => {
	const wrong = matching();
	const [card] = wrong.cards;
	if (!card) throw new Error('The readback lost its cards.');
	card.state = 'review';
	expect(() => {
		check(wrong);
	}).toThrow(`"${card.title}" ends review, not done.`);
	const unknown = matching();
	unknown.cards.push({
		id: 'card-x',
		title: 'New',
		state: 'ready',
		revision: 1,
		archived: false,
	});
	expect(() => {
		check(unknown);
	}).toThrow('The board holds a card the fixtures did not write, or has lost one.');
	const integrations = matching();
	integrations.integrations = ['integrations\\telegram.json 2 0'];
	expect(() => {
		check(integrations);
	}).toThrow('integrations/ is not empty');
});
