import type { PulsePartner, PulseSeat } from './pulse-data.ts';
import type { PulseLink, PulseMail, PulseParty } from './pulse-types.ts';
import type { TeamActivitySpan } from './team-activity-types.ts';

import { ageText, HOLD_REASON, talksWith } from './pulse-data.ts';
import { durationText, STATE_NAMES, timeText } from './team-activity-model.ts';
import { activityNode } from './team-activity-timeline.ts';

const RECENT = 5;
const MOST_PARTNERS = 4;

export interface CardFacts {
	seat: PulseSeat;
	links: readonly PulseLink[];
	mails: readonly PulseMail[];
	nameOf: (slug: string) => string;
	/** Oldest first, or what to say while there are none to show. */
	spans: readonly TeamActivitySpan[] | string;
	now: number;
}

function partyName(party: PulseParty, nameOf: CardFacts['nameOf']): string {
	if (party.kind === 'seat') return nameOf(party.slug);
	return party.kind === 'operator' ? 'you' : 'the Room';
}

/** "3 posts, 1 mail", without the one there is none of. */
function countText({ mails, posts }: PulsePartner): string {
	const count = (many: number, word: string): string[] =>
		many ? [`${many} ${word}${many === 1 ? '' : 's'}`] : [];
	return [...count(posts, 'post'), ...count(mails, 'mail')].join(', ');
}

function talkText({ links, mails, nameOf, seat }: CardFacts): string {
	const partners = talksWith(seat.slug, links, mails);
	if (partners.length === 0) return 'Nobody in the last hour';
	const shown = partners
		.slice(0, MOST_PARTNERS)
		.map((partner) => `${partyName(partner.party, nameOf)} (${countText(partner)})`);
	const more = partners.length - shown.length;
	return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

function recentItem(span: TeamActivitySpan): HTMLElement {
	const item = document.createElement('li');
	const length = durationText(span.to - span.from);
	item.append(
		activityNode('b', '', STATE_NAMES[span.state]),
		` ${length}${span.open ? ' so far' : ''}, from ${timeText(span.from, 'weekday')}`,
	);
	if (span.text) item.append(activityNode('span', '', span.text));
	return item;
}

/** What the seat's card says. The heading and the buttons are kept, so focus stays on them. */
export function drawCard(body: HTMLElement, facts: CardFacts): void {
	const { now, seat, spans } = facts;
	const list = document.createElement('dl');
	const row = (term: string, value: string): void => {
		list.append(activityNode('dt', '', term), activityNode('dd', '', value));
	};
	const state = [seat.word, seat.lasted].filter(Boolean).join(' ');
	row('State', seat.headDown ? `${state}, head-down` : state);
	if (seat.heldSince !== undefined)
		row('Held', `${ageText(seat.heldSince, now)}: ${HOLD_REASON}`);
	row('Unread mail', String(seat.unread));
	row('Talks with, last hour', talkText(facts));
	const recent = activityNode('ul', 'pulse-recent');
	const known =
		typeof spans === 'string' ? [] : spans.filter(({ state }) => state !== 'no-record');
	if (known.length) recent.append(...known.slice(-RECENT).reverse().map(recentItem));
	else {
		const note = typeof spans === 'string' ? spans : 'Nothing recorded yet';
		recent.append(activityNode('li', '', note));
	}
	body.replaceChildren(list, activityNode('h3', '', 'Recent activity'), recent);
}
