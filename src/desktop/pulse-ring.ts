import type { PulseSeat } from './pulse-data.ts';

import { setSweptLabel } from './letter-sweep.ts';
import { roleTag } from './member-identity.ts';
import { beatKey } from './pulse-beat.ts';
import { PULSE_GLYPHS } from './pulse-data.ts';
import { activityNode } from './team-activity-timeline.ts';

/** Room for a label beside, above or below the ring, and the widest the ring grows. */
const SIDE = 136;
const EDGE = 70;
const WIDEST = 340;
const STEPS = 720;
const LEAN = 12;

interface RingPoint {
	x: number;
	y: number;
	/** The side of the seat its label goes on, always away from the ring. */
	side: 'above' | 'below' | 'left' | 'right';
	/** How far a label beside its seat leans up or down, which keeps close neighbours apart. */
	lean: number;
}

interface Ring {
	radius: { x: number; y: number };
	points: RingPoint[];
}

function sideOf(angle: number): RingPoint['side'] {
	const across = Math.cos(angle);
	if (Math.abs(across) < 0.12) return Math.sin(angle) < 0 ? 'above' : 'below';
	return across < 0 ? 'left' : 'right';
}

/** `count` places at equal distances along an oval that follows the panel, the first at the top. */
function ringOf(count: number, width: number, height: number): Ring {
	const centre = { x: width / 2, y: height / 2 };
	const x = Math.max(40, Math.min(centre.x - SIDE, centre.y - EDGE, WIDEST));
	const y = Math.max(40, Math.min(centre.y - EDGE, Math.max(x, 300)));
	const at = (step: number) => {
		const angle = -Math.PI / 2 + (step / STEPS) * 2 * Math.PI;
		return { angle, x: centre.x + x * Math.cos(angle), y: centre.y + y * Math.sin(angle) };
	};
	const points: RingPoint[] = [];
	const lengths = [0];
	for (let step = 1; step <= STEPS; step++) {
		const [before, here] = [at(step - 1), at(step)];
		lengths.push((lengths.at(-1) ?? 0) + Math.hypot(here.x - before.x, here.y - before.y));
	}
	const whole = lengths.at(-1) ?? 0;
	for (let index = 0; index < count; index++) {
		const place = at(lengths.findIndex((length) => length >= (index / count) * whole));
		points.push({
			x: place.x,
			y: place.y,
			side: sideOf(place.angle),
			lean: LEAN * Math.sin(place.angle),
		});
	}
	return { radius: { x, y }, points };
}

/** Found by comparison, since a slug need not be a valid selector. */
export function seatNode(ring: HTMLElement, slug: string | undefined): HTMLElement | undefined {
	return [...ring.querySelectorAll<HTMLElement>('.pulse-seat')].find(
		(node) => node.dataset['slug'] === slug,
	);
}

function writeSeat(button: HTMLButtonElement, seat: PulseSeat): void {
	const classes = ['pulse-seat', `is-${seat.tone}`];
	if (seat.headDown) classes.push('is-head-down');
	if (seat.stuck) classes.push('is-stuck');
	button.className = classes.join(' ');
	button.setAttribute('aria-label', seat.label);
	const dot = activityNode('span', 'pulse-dot', PULSE_GLYPHS[seat.tone].glyph);
	if (seat.unread) dot.append(activityNode('span', 'pulse-unread', String(seat.unread)));
	const label = activityNode('span', 'pulse-label');
	const name = activityNode('b', '', seat.name);
	if (seat.pm) name.append(roleTag());
	const state = activityNode('span', '');
	state.append(activityNode('span', 'pulse-word'));
	if (seat.lasted !== undefined) state.append(` ${seat.lasted}`);
	label.append(name, state);
	button.replaceChildren(dot, label);
}

/**
 * Draws the operator and the seats into `ring`. A seat keeps its button from one drawing to the
 * next, so the keyboard stays where it is while the states around it change.
 */
export function drawRing(ring: HTMLElement, seats: readonly PulseSeat[], waiting: number): void {
	const shape = ringOf(seats.length + 1, ring.clientWidth, ring.clientHeight);
	const oval = ring.querySelector<HTMLElement>('.pulse-oval');
	if (oval) {
		oval.style.width = `${2 * shape.radius.x}px`;
		oval.style.height = `${2 * shape.radius.y}px`;
	}
	const place = (node: HTMLElement, point: RingPoint | undefined): void => {
		if (!point) return;
		node.style.left = `${point.x}px`;
		node.style.top = `${point.y}px`;
		node.dataset['side'] = point.side;
		node.style.setProperty('--pulse-lean', `${point.lean}px`);
	};
	const operator = ring.querySelector<HTMLElement>('.pulse-operator');
	if (operator) {
		place(operator, shape.points[0]);
		const count = operator.querySelector('.pulse-label span');
		if (count) count.textContent = waiting ? `${waiting} waiting` : 'nothing waiting';
	}
	const old = new Map(
		[...ring.querySelectorAll<HTMLButtonElement>('.pulse-seat')].map((node) => [
			node.dataset['slug'],
			node,
		]),
	);
	let before: Element | null = operator;
	for (const [index, seat] of seats.entries()) {
		let button = old.get(seat.slug);
		old.delete(seat.slug);
		if (!button) {
			button = activityNode('button', '');
			button.type = 'button';
			button.dataset['slug'] = seat.slug;
		}
		// Moving a node drops its focus, so one already in its place is left there.
		if (before?.nextElementSibling !== button) before?.after(button);
		before = button;
		const drawn = JSON.stringify(seat);
		if (button.dataset['drawn'] !== drawn) {
			button.dataset['drawn'] = drawn;
			writeSeat(button, seat);
		}
		// The word is written on every drawing, so moving letters stay in step with the roster's.
		const word = button.querySelector<HTMLElement>('.pulse-word');
		if (word) setSweptLabel(word, seat.word, seat.moves);
		place(button, shape.points[index + 1]);
	}
	for (const gone of old.values()) gone.remove();
}

/** What travels, with its word. */
function wayItem(way: string, word: string): HTMLElement {
	const item = activityNode('li', '');
	const mark = activityNode('span', `pulse-way is-${way}`);
	mark.setAttribute('aria-hidden', 'true');
	mark.append(activityNode('span', `pulse-traveler is-${way}`));
	item.append(mark, word);
	return item;
}

/**
 * Every sign Pulse can show, each with its word. It stays the same whatever is on screen: entries
 * that came and went with the states drew the eye for nothing (Phillip #124267).
 */
export function pulseLegend(): HTMLElement {
	const signs: [string, string, string][] = [
		...Object.entries(PULSE_GLYPHS).map(([tone, { glyph, word }]): [string, string, string] => [
			`pulse-dot is-${tone}`,
			glyph,
			word,
		]),
		['pulse-key is-head-down', '', 'head-down'],
		['pulse-key is-stuck', '', 'stuck'],
		['pulse-unread', '3', 'unread mail'],
	];
	const legend = activityNode('ul', 'pulse-legend');
	legend.setAttribute('aria-label', 'What the signs mean');
	legend.append(
		...signs.map(([className, glyph, word]) => {
			const item = activityNode('li', '');
			const mark = activityNode('span', className, glyph);
			mark.setAttribute('aria-hidden', 'true');
			item.append(mark, word);
			return item;
		}),
		wayItem('post', 'Room post'),
		wayItem('mail', 'mail'),
		beatKey(),
	);
	return legend;
}
