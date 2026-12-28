import type { TeamAgent } from './types.ts';

import { launchLabel } from './launch-phase-label.ts';
import { memberStateLabel } from './member-identity.ts';
import { UNAVAILABLE } from './observation-unavailable.ts';
import {
	partyKey,
	type PulseLink,
	type PulseMail,
	type PulseParty,
	type PulseReading,
} from './pulse-types.ts';
import { stateLabelMoves } from './state-label-motion.ts';
import { STOP_UNVERIFIED } from './stop-unverified-view.ts';

export type PulseTone =
	'busy' | 'ended' | 'needs-you' | 'off' | 'ready' | 'resting' | 'starting' | 'unverified';

/** Every glyph with its word for the legend, in the legend's order. */
export const PULSE_GLYPHS: Record<PulseTone, { glyph: string; word: string }> = {
	ready: { glyph: '✓', word: 'ready' },
	busy: { glyph: '~', word: 'busy' },
	'needs-you': { glyph: '!', word: 'needs you' },
	resting: { glyph: 'z', word: 'resting' },
	starting: { glyph: '…', word: 'starting' },
	off: { glyph: '○', word: 'not running here' },
	unverified: { glyph: '?', word: 'not verified' },
	ended: { glyph: '✕', word: 'ended unexpectedly' },
};

export interface PulseSeat {
	slug: string;
	name: string;
	/** Marked beside the name, as in the roster. */
	pm: boolean;
	tone: PulseTone;
	/** The word the roster shows for this state. */
	word: string;
	/** How long this state has lasted, "42 min"; absent while nobody knows. */
	lasted?: string;
	/** Whether the word's letters light in turn, as they do in the roster. */
	moves: boolean;
	headDown: boolean;
	unread: number;
	/** When the provider gate began holding this teammate's notices. */
	heldSince?: number;
	/** Mail waits for a teammate who looks free, and nothing is getting through. */
	stuck: boolean;
	/** "Name, PM, state for how long, N unread mail, held: reason", for a screen reader. */
	label: string;
}

export interface PulseWaiting {
	key: string;
	slug: string;
	name: string;
	what: string;
	/** Absent for a raised hand, which carries no time. */
	at?: number;
	/** The Room post to open; without one, the teammate's session is what to open. */
	post?: number;
}

function toneOf(agent: TeamAgent, word: string): PulseTone {
	if (word === STOP_UNVERIFIED || word === UNAVAILABLE) return 'unverified';
	if (word === launchLabel(agent)) return 'starting';
	switch (agent.status) {
		case 'exited':
			return agent.exitCode === 0 ? 'off' : 'ended';
		case 'unknown':
			return 'unverified';
		case 'running':
		case 'elsewhere':
			break;
		default:
			return 'off';
	}
	switch (word) {
		case 'Needs you':
			return 'needs-you';
		case 'Resting':
			return 'resting';
		case 'Ready':
			return 'ready';
		case 'Busy':
		case 'Compacting…':
			return 'busy';
		default:
			return 'off';
	}
}

export function pulseSeat(
	agent: TeamAgent,
	lastedOf: (slug: string, tone: PulseTone) => string | undefined = () => undefined,
): PulseSeat {
	const word = memberStateLabel(agent);
	const tone = toneOf(agent, word);
	const moves = stateLabelMoves(agent, word, launchLabel(agent));
	// Compacting is busy too, but the time is how long they have been busy.
	const known = lastedOf(agent.slug, tone);
	const lasted = moves ? undefined : known;
	const unread = agent.unreadMail ?? 0;
	const heldSince = agent.noticeHold?.startedAt;
	const held = heldSince !== undefined;
	const headDown = agent.headDown?.phase === 'active';
	const pm = agent.memberType === 'pm';
	return {
		slug: agent.slug,
		name: agent.name,
		pm,
		tone,
		word,
		...(lasted === undefined ? {} : { lasted }),
		moves,
		headDown,
		unread,
		...(held ? { heldSince } : {}),
		stuck: held && unread > 0 && (tone === 'ready' || tone === 'resting'),
		label: [
			agent.name,
			pm ? 'PM' : '',
			lasted === undefined ? word : `${word} for ${lasted}`,
			headDown ? 'head-down' : '',
			unread ? `${unread} unread mail` : '',
			held ? `held: ${HOLD_REASON}` : '',
		]
			.filter(Boolean)
			.join(', '),
	};
}

/** The one reason the provider gate holds notices for (mail-session.ts, provider-not-idle). */
export const HOLD_REASON = 'the provider is not idle';

const QUESTION_WORDS = { approval: 'asks Yes or No', question: 'question' } as const;

/**
 * What waits for the operator: raised hands first, since they carry no time, then requests
 * and questions, newest first. A head-down request is also a Room question, and is listed once.
 */
export function pulseWaiting(
	agents: readonly TeamAgent[],
	questions: PulseReading['questions'],
): PulseWaiting[] {
	const names = new Map(agents.map(({ name, slug }) => [slug, name]));
	const requests = new Set(
		agents.flatMap(({ headDown }) =>
			headDown?.phase === 'requested' ? [headDown.questionId] : [],
		),
	);
	const hands = agents
		.filter((agent) => pulseSeat(agent).tone === 'needs-you')
		.map(({ name, slug, stuckStart }) => ({
			key: `hand-${slug}`,
			slug,
			name,
			what: stuckStart ? "hasn't started" : 'needs you',
		}));
	const asked = questions.map(({ at, id, kind, slug }) => ({
		key: `post-${id}`,
		slug,
		name: names.get(slug) ?? slug,
		what: requests.has(id) ? 'head-down request' : QUESTION_WORDS[kind],
		at,
		post: id,
	}));
	return [...hands, ...asked];
}

export interface PulsePartner {
	party: PulseParty;
	posts: number;
	mails: number;
}

/**
 * Who a teammate has written to or heard from in the last hour, the most first. A post counts for
 * whom it answers or for the Room, not for everyone it addresses.
 */
export function talksWith(
	slug: string,
	links: readonly PulseLink[],
	mails: readonly PulseMail[],
): PulsePartner[] {
	const partners = new Map<string, PulsePartner>();
	const count = (from: PulseParty, to: PulseParty, what: 'mails' | 'posts'): void => {
		const sent = partyKey(from) === slug;
		if (sent === (partyKey(to) === slug)) return;
		const party = sent ? to : from;
		const partner = partners.get(partyKey(party)) ?? { party, posts: 0, mails: 0 };
		partner[what]++;
		partners.set(partyKey(party), partner);
	};
	for (const { from, to } of links) count(from, to, 'posts');
	for (const { from, to } of mails)
		count({ kind: 'seat', slug: from }, { kind: 'seat', slug: to }, 'mails');
	return [...partners.values()].sort((a, b) => b.posts + b.mails - a.posts - a.mails);
}

/** A running clock from 00:00, with the hours in front once there are any. */
export function clockText(since: number, now: number): string {
	const seconds = Math.floor(Math.max(0, now - since) / 1000);
	const pad = (value: number): string => String(value).padStart(2, '0');
	const hours = Math.floor(seconds / 3600);
	const rest = `${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
	return hours ? `${hours}:${rest}` : rest;
}

/** "just now", "14m", "3h" or "2d", short enough for a chip. */
export function ageText(since: number, now: number): string {
	const minutes = Math.floor(Math.max(0, now - since) / 60_000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
