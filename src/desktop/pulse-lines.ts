import type { PulseLink, PulseMail, PulseParty } from './pulse-types.ts';

import { seatNode } from './pulse-ring.ts';
import { activityNode } from './team-activity-timeline.ts';

const TRAVEL_MS = 1400;
const FLASH_MS = 900;
/** More than this at once is a catch-up after a pause, not a conversation to follow. */
const MOST = 6;

type Way = 'mail' | 'post';

/** One post or mail on its way, with everyone it reaches. */
interface Move {
	at: number;
	/** Everyone it reaches, and its sender: they flash where nothing may travel. */
	touches: HTMLElement[];
	play: () => Promise<unknown>;
}

function placeOf(ring: HTMLElement, party: PulseParty): HTMLElement | undefined {
	if (party.kind === 'seat') return seatNode(ring, party.slug);
	return ring.querySelector<HTMLElement>(`.pulse-${party.kind}`) ?? undefined;
}

/** Lights up once. The outline is a ring of its own, so no other ring changes. */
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

/** Settles once the sign has arrived. */
async function travel(
	ring: HTMLElement,
	from: HTMLElement,
	to: HTMLElement,
	way: Way,
): Promise<void> {
	const start = { x: from.offsetLeft, y: from.offsetTop };
	const end = { x: to.offsetLeft, y: to.offsetTop };
	const [dx, dy] = [end.x - start.x, end.y - start.y];
	const line = activityNode('span', `pulse-line is-${way}`);
	line.style.left = `${start.x}px`;
	line.style.top = `${start.y}px`;
	line.style.width = `${Math.hypot(dx, dy)}px`;
	line.style.rotate = `${Math.atan2(dy, dx)}rad`;
	const sign = activityNode('span', `pulse-traveler is-${way}`);
	sign.style.left = line.style.left;
	sign.style.top = line.style.top;
	// Behind the seats: the first children of the ring are painted first.
	ring.prepend(line, sign);
	const timing = { duration: TRAVEL_MS, easing: 'ease-in-out' };
	line.animate([{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 0 }], timing);
	try {
		await sign.animate([{ translate: '0 0' }, { translate: `${dx}px ${dy}px` }], timing)
			.finished;
	} finally {
		line.remove();
		sign.remove();
	}
}

/**
 * A post goes to whom it answers, or to the Room. Whom it addresses besides, it reaches from the
 * Room, all of them at once, so a reply that addresses others goes both ways.
 */
function postMove(ring: HTMLElement, { at, from, onward, to }: PulseLink): Move[] {
	const start = placeOf(ring, from);
	const room = placeOf(ring, { kind: 'room' });
	if (!start || !room) return [];
	const end = placeOf(ring, to);
	const others = onward.flatMap((party) => placeOf(ring, party) ?? []);
	const direct = new Set(end && end !== start ? [end] : []);
	if (others.length > 0) direct.add(room);
	if (direct.size === 0) return [];
	const deliver = async (node: HTMLElement): Promise<void> => {
		await travel(ring, start, node, 'post');
		if (node === room)
			await Promise.all(others.map((other) => travel(ring, room, other, 'post')));
	};
	return [
		{
			at,
			touches: [start, ...direct, ...others],
			play: () => Promise.all([...direct].map(deliver)),
		},
	];
}

function mailMove(ring: HTMLElement, { at, from, to }: PulseMail): Move[] {
	const [start, end] = [seatNode(ring, from), seatNode(ring, to)];
	if (!start || !end) return [];
	return [{ at, touches: [start, end], play: () => travel(ring, start, end, 'mail') }];
}

/** How many are on their way. One that goes on from the Room outlasts the next reading. */
let moving = 0;

/** Shows new posts and mail on their way, or as a flash of everyone they reach. */
export function playMoves(
	ring: HTMLElement,
	links: readonly PulseLink[],
	mails: readonly PulseMail[],
	reduced: boolean,
): void {
	const moves = [
		...links.flatMap((link) => postMove(ring, link)),
		...mails.flatMap((mail) => mailMove(ring, mail)),
	]
		.sort((a, b) => b.at - a.at)
		.slice(0, MOST - moving);
	if (reduced) {
		for (const node of new Set(moves.flatMap(({ touches }) => touches))) flash(node);
		return;
	}
	for (const { play } of moves) {
		moving++;
		void play()
			.catch(() => undefined)
			.finally(() => {
				moving--;
			});
	}
}
