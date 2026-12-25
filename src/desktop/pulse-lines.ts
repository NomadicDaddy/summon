import type { PulseLink, PulseParty } from './pulse-types.ts';

import { seatNode } from './pulse-ring.ts';
import { activityNode } from './team-activity-timeline.ts';

const TRAVEL_MS = 1400;
const FLASH_MS = 900;
/** More than this at once is a catch-up after a pause, not a conversation to follow. */
const MOST = 6;

function placeOf(ring: HTMLElement, party: PulseParty): HTMLElement | undefined {
	if (party.kind === 'seat') return seatNode(ring, party.slug);
	return ring.querySelector<HTMLElement>(`.pulse-${party.kind}`) ?? undefined;
}

/** Both ends light up once. The outline is a ring of its own, so no other ring changes. */
function flash(node: HTMLElement): void {
	const mark = activityNode('span', 'pulse-flash');
	node.prepend(mark);
	void mark
		.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FLASH_MS, easing: 'ease-out' })
		.finished.finally(() => {
			mark.remove();
		})
		.catch(() => undefined);
}

function travel(ring: HTMLElement, from: HTMLElement, to: HTMLElement): void {
	const start = { x: from.offsetLeft, y: from.offsetTop };
	const end = { x: to.offsetLeft, y: to.offsetTop };
	const [dx, dy] = [end.x - start.x, end.y - start.y];
	const line = activityNode('span', 'pulse-line');
	line.style.left = `${start.x}px`;
	line.style.top = `${start.y}px`;
	line.style.width = `${Math.hypot(dx, dy)}px`;
	line.style.rotate = `${Math.atan2(dy, dx)}rad`;
	const dot = activityNode('span', 'pulse-traveller');
	dot.style.left = line.style.left;
	dot.style.top = line.style.top;
	// Behind the seats: the first children of the ring are painted first.
	ring.prepend(line, dot);
	const timing = { duration: TRAVEL_MS, easing: 'ease-in-out' };
	line.animate([{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 0 }], timing);
	void dot
		.animate([{ translate: '0 0' }, { translate: `${dx}px ${dy}px` }], timing)
		.finished.finally(() => {
			line.remove();
			dot.remove();
		})
		.catch(() => undefined);
}

/** Shows new posts as lines between their ends, or as a flash of both ends under reduced motion. */
export function playLinks(ring: HTMLElement, links: readonly PulseLink[], reduced: boolean): void {
	for (const { from, to } of links.slice(-MOST)) {
		const [start, end] = [placeOf(ring, from), placeOf(ring, to)];
		if (!start || !end || start === end) continue;
		if (reduced) {
			flash(start);
			flash(end);
		} else travel(ring, start, end);
	}
}
