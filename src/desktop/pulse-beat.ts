import type { PulseReading } from './pulse-types.ts';

import { clockTime } from './pulse-next.ts';
import { PULSE_LINK_MS } from './pulse-times.ts';
import { activityNode } from './team-activity-timeline.ts';
import { setupActivityTooltip } from './team-activity-tooltip.ts';

const MINUTE = 60_000;
const MINUTES = PULSE_LINK_MS / MINUTE;
/** The drawing's own units. It is stretched to the row's width, and a line keeps its thickness. */
const HEIGHT = 30;
const TOP = 3;
const FOOT = HEIGHT - 2;
const SVG = 'http://www.w3.org/2000/svg';

export interface BeatMinute {
	/** When the minute began. */
	at: number;
	posts: number;
	mails: number;
}

/** The last hour by the clock's minutes, oldest first; the last one is still running. */
export function beatMinutes(
	{ links, mails }: Pick<PulseReading, 'links' | 'mails'>,
	now: number,
): BeatMinute[] {
	const first = Math.floor(now / MINUTE) - MINUTES + 1;
	const minutes = Array.from({ length: MINUTES }, (_, index) => ({
		at: (first + index) * MINUTE,
		posts: 0,
		mails: 0,
	}));
	const minuteOf = (at: number) => minutes[Math.floor(at / MINUTE) - first];
	for (const { at } of links) {
		const minute = minuteOf(at);
		if (minute) minute.posts++;
	}
	for (const { at } of mails) {
		const minute = minuteOf(at);
		if (minute) minute.mails++;
	}
	return minutes;
}

const count = (many: number, word: string): string =>
	`${many} ${word}${many === 1 || word === 'mail' ? '' : 's'}`;
const both = (posts: number, mails: number): string =>
	`${count(posts, 'post')}, ${count(mails, 'mail')}`;
const sum = (minutes: readonly BeatMinute[], what: 'mails' | 'posts'): number =>
	minutes.reduce((total, minute) => total + minute[what], 0);

function shape(tag: string, attributes: Record<string, number | string>): SVGElement {
	const node = document.createElementNS(SVG, tag);
	for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
	return node;
}

/** The posts and mail of the last hour, minute by minute, from what Pulse has read anyway. */
export function pulseBeat(panel: HTMLElement): {
	root: HTMLElement;
	draw: (reading: PulseReading, now: number) => void;
} {
	const root = activityNode('div', 'pulse-beat');
	const svg = shape('svg', {
		viewBox: `0 0 ${MINUTES} ${HEIGHT}`,
		preserveAspectRatio: 'none',
		role: 'img',
	});
	root.append(activityNode('span', '', 'an hour ago'), svg, activityNode('span', '', 'now'));
	let minutes: BeatMinute[] = [];
	let drawn = '';
	const update = setupActivityTooltip(panel, (target) => {
		const minute = target.matches('.pulse-beat rect')
			? minutes[Number(target.getAttribute('x'))]
			: undefined;
		if (!minute) return;
		const { at, mails, posts } = minute;
		return { title: clockTime(at), text: both(posts, mails) };
	});
	return {
		root,
		draw: (reading, now) => {
			minutes = beatMinutes(reading, now);
			const next = JSON.stringify(minutes);
			if (next === drawn) return;
			drawn = next;
			// A quiet hour stays flat: one lone post is not a peak.
			const most = Math.max(4, ...minutes.map(({ mails, posts }) => posts + mails));
			const points = minutes
				.map(({ mails, posts }, index) => {
					const y = FOOT - ((posts + mails) / most) * (FOOT - TOP);
					return `${index + 0.5},${y.toFixed(1)}`;
				})
				.join(' ');
			svg.setAttribute(
				'aria-label',
				`Last hour: ${both(sum(minutes, 'posts'), sum(minutes, 'mails'))}`,
			);
			svg.replaceChildren(
				shape('polygon', { points: `0.5,${FOOT} ${points} ${MINUTES - 0.5},${FOOT}` }),
				shape('polyline', { points }),
				...minutes.map((_, x) => shape('rect', { x, y: 0, width: 1, height: HEIGHT })),
			);
			update();
		},
	};
}

/** The line's own sign for the legend. */
export function beatKey(): HTMLElement {
	const item = activityNode('li', '');
	const svg = shape('svg', { viewBox: '0 0 34 12', class: 'pulse-beat-key' });
	svg.setAttribute('aria-hidden', 'true');
	svg.append(shape('polyline', { points: '0,10 8,10 12,3 16,9 21,1 25,10 34,10' }));
	item.append(svg, 'posts and mail per minute');
	return item;
}
