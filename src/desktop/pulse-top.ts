import type { PulseWaiting } from './pulse-data.ts';
import type { PulseJob, PulseReading } from './pulse-types.ts';

import { ageText, clockText } from './pulse-data.ts';
import { dueTime } from './pulse-next.ts';
import { activityNode } from './team-activity-timeline.ts';

interface PulseTop {
	root: HTMLElement;
	draw: (reading: PulseReading, waiting: readonly PulseWaiting[], facts: TopFacts) => void;
	/** Counts the held slots on between two readings. */
	tick: (now: number) => void;
}
interface TopFacts {
	nameOf: (slug: string) => string;
	now: number;
}

const waitingText = ({ at, what }: PulseWaiting, now: number): string =>
	at === undefined ? what : `${what}, ${ageText(at, now)}`;

/** The title gives way, never the time. */
function jobChip({ at, slug, title }: PulseJob, { nameOf, now }: TopFacts): HTMLElement {
	const chip = activityNode('span', 'pulse-chip pulse-job');
	chip.title = `${nameOf(slug)}: ${title}`;
	chip.append(
		activityNode('b', '', 'Next'),
		activityNode('span', 'pulse-job-title', title),
		activityNode('span', '', dueTime(at, now)),
	);
	return chip;
}

function problemChip(text: string, problem: string): HTMLElement {
	const chip = activityNode('span', 'pulse-chip', text);
	chip.title = problem;
	return chip;
}

/** The one row above the ring: the title, the slots, the next job and what waits for the operator. */
export function pulseTop(open: (item: PulseWaiting) => void): PulseTop {
	const root = activityNode('div', 'pulse-top');
	const title = activityNode('h2', '', 'Pulse');
	title.id = 'pulse-title';
	const slots = activityNode('div', 'pulse-slots');
	const wait = activityNode('div', 'pulse-waiting');
	const first = activityNode('button', 'pulse-chip pulse-first');
	const more = activityNode('button', 'pulse-chip pulse-more');
	const rest = activityNode('ul', 'pulse-rest');
	first.type = 'button';
	more.type = 'button';
	rest.id = 'pulse-rest';
	rest.popover = 'auto';
	more.setAttribute('popovertarget', rest.id);
	wait.append(activityNode('span', 'pulse-waiting-title', 'Waiting on you'), first, more, rest);
	root.append(title, slots, wait);
	let items: readonly PulseWaiting[] = [];
	first.addEventListener('click', () => {
		if (items[0]) open(items[0]);
	});
	rest.addEventListener('click', ({ target }) => {
		const key =
			target instanceof Element ? target.closest('button')?.dataset['key'] : undefined;
		const item = items.find((candidate) => candidate.key === key);
		if (!item) return;
		rest.hidePopover();
		open(item);
	});
	let drawnRest = '';
	let clocks: { since: number; text: HTMLElement }[] = [];
	const tick = (now: number): void => {
		for (const { since, text } of clocks) text.textContent = clockText(since, now);
	};
	return {
		root,
		tick,
		draw: (reading, waiting, { nameOf, now }) => {
			items = waiting;
			clocks = [];
			const turns = new Map(reading.turns.map(({ slot, slug }) => [slot, nameOf(slug)]));
			const chips = reading.slots.map(({ since, slot, slug }) => {
				const chip = activityNode('span', 'pulse-chip');
				const text = activityNode('span', 'pulse-clock');
				clocks.push({ since, text });
				chip.append(activityNode('b', '', `Slot ${slot}`), ` ${nameOf(slug)} `, text);
				const turn = turns.get(slot);
				turns.delete(slot);
				if (turn) chip.append(activityNode('span', 'pulse-turn', `then ${turn}`));
				return chip;
			});
			// Nobody holds these with a lease. A run without one may still be going on, so not "free".
			for (const [slot, name] of turns) {
				const chip = activityNode('span', 'pulse-chip is-turn');
				chip.append(activityNode('b', '', `Slot ${slot}`), ` next ${name}`);
				chips.push(chip);
			}
			if (reading.slotProblem)
				chips.push(problemChip('Slots unavailable', reading.slotProblem));
			if (reading.nextJob) chips.push(jobChip(reading.nextJob, { nameOf, now }));
			if (reading.jobProblem)
				chips.push(problemChip('Next job unavailable', reading.jobProblem));
			slots.replaceChildren(...chips);
			tick(now);
			const [foremost, ...others] = waiting;
			wait.hidden = foremost === undefined;
			if (!foremost) return;
			first.replaceChildren(
				activityNode('b', '', foremost.name),
				` ${waitingText(foremost, now)}`,
			);
			more.hidden = others.length === 0;
			more.textContent = `+${others.length}`;
			more.setAttribute('aria-label', `${others.length} more waiting on you`);
			const texts = others.map((item) => [item.key, item.name, waitingText(item, now)]);
			const drawn = JSON.stringify(texts);
			// An open list is redrawn only when it changed, so the keyboard keeps its place in it.
			if (drawn === drawnRest) return;
			drawnRest = drawn;
			rest.replaceChildren(
				...texts.map(([key = '', name, text]) => {
					const item = document.createElement('li');
					const button = activityNode('button', '');
					button.type = 'button';
					button.dataset['key'] = key;
					button.append(activityNode('b', '', name), ` ${text ?? ''}`);
					item.append(button);
					return item;
				}),
			);
		},
	};
}
