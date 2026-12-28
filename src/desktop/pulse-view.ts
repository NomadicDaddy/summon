import type { PulseMotion } from '../team-settings.ts';
import type { PulseSeat, PulseWaiting } from './pulse-data.ts';
import type { PulseReading } from './pulse-types.ts';
import type { TeamActivityRow } from './team-activity-types.ts';
import type { TeamSnapshot } from './types.ts';

import { faultText, reportFault } from './fault-report.ts';
import { readableError } from './ipc-error.ts';
import { jumpToMessage } from './jump.ts';
import { pulseBeat } from './pulse-beat.ts';
import { drawCard } from './pulse-card.ts';
import { pulseSeat, pulseWaiting } from './pulse-data.ts';
import { playMoves } from './pulse-lines.ts';
import { pulseCover } from './pulse-place.ts';
import { drawLegend, drawRing, seatNode } from './pulse-ring.ts';
import { pulseSince } from './pulse-since.ts';
import { pulseTop } from './pulse-top.ts';
import { element } from './required-element.ts';
import { activityNode } from './team-activity-timeline.ts';

const REFRESH_MS = 2_000;
const READING = 'Reading…';

interface PulseCard {
	root: HTMLElement;
	heading: HTMLElement;
	body: HTMLElement;
	open: HTMLButtonElement;
	close: HTMLButtonElement;
}

function buildCard(): PulseCard {
	const root = activityNode('aside', 'pulse-card');
	root.hidden = true;
	root.setAttribute('aria-labelledby', 'pulse-card-title');
	const heading = activityNode('h2', '');
	heading.id = 'pulse-card-title';
	heading.tabIndex = -1;
	const body = activityNode('div', 'pulse-card-body');
	const open = activityNode('button', 'primary', 'Open session');
	const close = activityNode('button', '', 'Close');
	open.type = 'button';
	close.type = 'button';
	const actions = activityNode('div', 'pulse-card-actions');
	actions.append(open, close);
	root.append(heading, body, actions);
	return { root, heading, body, open, close };
}

function buildRing(): HTMLElement {
	const ring = activityNode('div', 'pulse-ring');
	const operator = activityNode('div', 'pulse-operator');
	const label = activityNode('span', 'pulse-label');
	label.append(activityNode('b', '', 'You'), activityNode('span', ''));
	operator.append(activityNode('span', 'pulse-dot', '☺'), label);
	ring.append(
		activityNode('div', 'pulse-oval'),
		activityNode('div', 'pulse-room', 'Room'),
		operator,
	);
	return ring;
}

/**
 * The live picture of the team. It fills the empty panel, or covers whatever is open on request.
 * The returned function takes every snapshot, once the roster is drawn.
 */
export function setupPulse(
	selectMember: (slug: string) => Promise<boolean>,
): (value: TeamSnapshot) => void {
	const panel = element('pulse');
	const ring = buildRing();
	const legend = activityNode('ul', 'pulse-legend');
	legend.setAttribute('aria-label', 'What the signs mean');
	const problem = activityNode('p', 'pulse-problem');
	problem.setAttribute('role', 'alert');
	problem.hidden = true;
	const card = buildCard();
	const stage = activityNode('div', 'pulse-stage');
	stage.append(ring, card.root);

	let snapshot: TeamSnapshot = { agents: [], selected: '' };
	let seats: PulseSeat[] = [];
	let reading: PulseReading = { links: [], mails: [], questions: [], slots: [], turns: [] };
	let through: number | undefined;
	let shownAt = 0;
	/** The rows, or why there are none to show. */
	let history: TeamActivityRow[] | string = READING;
	const since = pulseSince();
	let shownSeat: string | undefined;
	let timer: number | undefined;
	let clock: number | undefined;
	let busy = false;
	let motion: PulseMotion = 'system';
	const system = window.matchMedia('(prefers-reduced-motion: reduce)');
	const reduced = (): boolean => (motion === 'system' ? system.matches : motion === 'reduced');
	const nameOf = (slug: string): string =>
		snapshot.agents.find((agent) => agent.slug === slug)?.name ?? slug;

	const closeCard = (): void => {
		const node = seatNode(ring, shownSeat);
		shownSeat = undefined;
		card.root.hidden = true;
		draw();
		node?.focus();
	};
	const drawSeatCard = (now: number): void => {
		const seat = seats.find(({ slug }) => slug === shownSeat);
		if (!seat) {
			if (shownSeat !== undefined) closeCard();
			return;
		}
		card.heading.textContent = seat.name;
		card.open.textContent =
			seat.tone === 'off' || seat.tone === 'ended' ? 'Select' : 'Open session';
		drawCard(card.body, {
			seat,
			links: reading.links,
			mails: reading.mails,
			nameOf,
			spans:
				typeof history === 'string'
					? history
					: (history.find(({ slug }) => slug === seat.slug)?.spans ?? []),
			now,
		});
	};
	const readHistory = (): Promise<string | TeamActivityRow[]> =>
		window.team.teamActivity().catch((cause: unknown) => {
			reportFault({ level: 'error', source: 'team.pulse', text: faultText(cause) });
			return 'The history could not be read';
		});
	/** Without the history, the times start at the next change. */
	const learnSince = async (): Promise<void> => {
		since.clear();
		draw();
		const rows = await readHistory();
		if (typeof rows === 'string') return;
		since.learn(rows);
		draw();
	};
	const openCard = (slug: string): void => {
		shownSeat = slug;
		history = READING;
		card.root.hidden = false;
		draw();
		card.heading.focus();
		void readHistory().then((rows) => {
			history = rows;
			if (shownSeat === slug) drawSeatCard(Date.now());
		});
	};
	const openWaiting = ({ post, slug }: PulseWaiting): void => {
		if (post === undefined) openCard(slug);
		else void jumpToMessage(post);
	};
	const top = pulseTop(openWaiting);
	const beat = pulseBeat(panel);

	function draw(): void {
		if (panel.hidden) return;
		const now = Date.now();
		seats = snapshot.agents.map((agent) =>
			pulseSeat(agent, (slug, tone) => since.lasted(slug, tone, now)),
		);
		const waiting = pulseWaiting(snapshot.agents, reading.questions);
		top.draw(reading, waiting, { nameOf, now });
		drawRing(ring, seats, waiting.length);
		beat.draw(reading, now);
		drawLegend(legend, seats);
		drawSeatCard(now);
	}
	const load = async (): Promise<void> => {
		if (busy || document.hidden) return;
		busy = true;
		try {
			// The setting is read each time, so a change counts at once. Its own page reports a failure.
			const [read, settings] = await Promise.all([
				window.team.pulse(),
				window.team.settings().catch(() => undefined),
			]);
			const present = new Set(snapshot.agents.map(({ slug }) => slug));
			const shownMails = new Set(reading.mails.map(({ id }) => id));
			reading = {
				...read,
				mails: read.mails.filter(({ from, to }) => present.has(from) && present.has(to)),
			};
			motion = settings?.pulseMotion ?? motion;
			problem.hidden = true;
			draw();
			const last = reading.links.at(-1)?.id ?? through ?? 0;
			// The first reading is history. Only what arrives while the picture is open moves.
			if (through !== undefined) {
				const seen = through;
				playMoves(
					ring,
					reading.links.filter(({ id }) => id > seen),
					// Mail handled before the picture opened is found a moment later, and is history too.
					reading.mails.filter(({ at, id }) => at >= shownAt && !shownMails.has(id)),
					reduced(),
				);
			}
			through = last;
			panel.classList.toggle('is-still', reduced());
		} catch (cause: unknown) {
			if (problem.hidden)
				reportFault({ level: 'error', source: 'team.pulse', text: faultText(cause) });
			problem.textContent = `${readableError(cause)} The lines, slots and questions were not refreshed.`;
			problem.hidden = false;
		} finally {
			busy = false;
		}
	};
	const cover = pulseCover(panel, (shown) => {
		window.clearInterval(timer);
		window.clearInterval(clock);
		if (!shown) {
			shownSeat = undefined;
			card.root.hidden = true;
			return;
		}
		through = undefined;
		shownAt = Date.now();
		void learnSince();
		void load();
		timer = window.setInterval(() => void load(), REFRESH_MS);
		clock = window.setInterval(() => top.tick(Date.now()), 1000);
	});

	panel.append(top.root, problem, stage, beat.root, legend);
	ring.addEventListener('click', ({ target }) => {
		const seat = target instanceof Element ? target.closest<HTMLElement>('.pulse-seat') : null;
		if (seat?.dataset['slug'] !== undefined) openCard(seat.dataset['slug']);
	});
	card.close.addEventListener('click', closeCard);
	card.open.addEventListener('click', () => {
		const slug = shownSeat;
		if (slug === undefined) return;
		cover.leave();
		void selectMember(slug);
	});
	const onKey = (event: KeyboardEvent): void => {
		if (event.key !== 'Escape' || event.defaultPrevented || panel.hidden) return;
		if (panel.querySelector(':popover-open')) return;
		event.preventDefault();
		if (shownSeat === undefined) cover.escape();
		else closeCard();
	};
	panel.addEventListener('keydown', onKey);
	// Changes while the window was hidden were seen late, or not at all.
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden && !panel.hidden) void learnSince();
	});
	// The button that opened the picture still has the keyboard, so Escape works from there too.
	element('pulse-toggle').addEventListener('keydown', onKey);
	new ResizeObserver(draw).observe(ring);
	return (value) => {
		snapshot = value;
		cover.update(value.selected, value.agents.length > 0);
		draw();
	};
}
