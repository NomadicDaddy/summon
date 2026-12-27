import { expect, test } from 'bun:test';

import type { PulseLink } from '../src/desktop/pulse-types.ts';
import type { TeamAgent } from '../src/desktop/types.ts';
import type { HeadDownView } from '../src/head-down-model.ts';

import {
	ageText,
	clockText,
	pulseSeat,
	pulseWaiting,
	talksWith,
} from '../src/desktop/pulse-data.ts';

const now = Date.parse('2026-12-25T18:00:00Z');
const minute = 60_000;

const agent = (slug: string, fields: Partial<TeamAgent> = {}): TeamAgent => ({
	slug,
	name: slug.charAt(0).toUpperCase() + slug.slice(1),
	provider: 'claude',
	cwd: 'D:/work',
	status: 'running',
	...fields,
});
const headDown = (phase: 'active' | 'requested', questionId = 7): HeadDownView => ({
	id: 'grant',
	questionId,
	phase,
	goal: 'Goal',
	completion: 'Done',
	overdue: false,
});

test('a seat takes the word of the roster and one glyph for it', () => {
	const seats: [Partial<TeamAgent>, string, string][] = [
		[{}, 'ready', 'Ready'],
		[{ activity: 'busy' }, 'busy', 'Busy'],
		[{ providerTurn: 'busy' }, 'busy', 'Busy'],
		[{ nativeCompacting: true, ownedSession: true }, 'busy', 'Compacting…'],
		[{ activity: 'needs-user' }, 'needs-you', 'Needs you'],
		[{ restConfirmation: 'confirmed' }, 'resting', 'Resting'],
		[{ status: 'elsewhere' }, 'off', 'In another window'],
		[{ status: 'offline' }, 'off', 'Not running'],
		[{ status: 'hibernated' }, 'off', 'Hibernated'],
		[{ status: 'stopped' }, 'off', 'Stopped by operator'],
		[{ status: 'unknown' }, 'unverified', 'Lock held, not verified'],
		[{ stopUnverified: true }, 'unverified', 'Stop unverified'],
		[{ observationUnavailable: true, ownedSession: true }, 'unverified', 'Status unavailable'],
	];
	for (const [fields, tone, word] of seats) {
		const seat = pulseSeat(agent('carl', fields));
		expect([seat.tone, seat.word]).toEqual([tone, word]);
	}
});

test('the word walks where it does in the roster', () => {
	const moves = (fields: Partial<TeamAgent>) => pulseSeat(agent('carl', fields)).moves;
	expect(moves({ nativeCompacting: true, ownedSession: true })).toBe(true);
	expect([moves({ activity: 'busy' }), moves({}), moves({ status: 'offline' })]).toEqual([
		false,
		false,
		false,
	]);
});

test('only a session nobody ended is red', () => {
	const tone = (exitCode?: number) =>
		pulseSeat(
			agent('pepper', { status: 'exited', ...(exitCode === undefined ? {} : { exitCode }) }),
		).tone;
	expect([tone(1), tone(), tone(0)]).toEqual(['ended', 'ended', 'off']);
	expect(pulseSeat(agent('pepper', { status: 'stopped', exitCode: 1 })).tone).toBe('off');
});

test('a free teammate whose mail is held is stuck, and the name says all of it', () => {
	const noticeHold = { kind: 'provider-not-idle' as const, startedAt: now - 14 * minute };
	const stuck = pulseSeat(agent('carl', { unreadMail: 4, noticeHold }));
	expect(stuck).toMatchObject({ stuck: true, unread: 4, heldSince: now - 14 * minute });
	expect(stuck.label).toBe('Carl, Ready, 4 unread mail, held: the provider is not idle');
	expect(pulseSeat(agent('carl', { unreadMail: 4 })).stuck).toBe(false);
	expect(pulseSeat(agent('carl', { noticeHold })).stuck).toBe(false);
	const busy = pulseSeat(
		agent('carl', {
			activity: 'busy',
			unreadMail: 4,
			noticeHold,
			headDown: headDown('active'),
		}),
	);
	expect(busy.stuck).toBe(false);
	expect(busy.label).toBe('Carl, Busy, head-down, 4 unread mail, held: the provider is not idle');
});

test('the PM is marked by the stored role, and the name says so', () => {
	const pm = pulseSeat(agent('steward', { memberType: 'pm' }));
	expect([pm.pm, pm.label]).toEqual([true, 'Steward, PM, Ready']);
	expect(pulseSeat(agent('steward')).pm).toBe(false);
});

test('raised hands come first, then the newest question, and a head-down request once', () => {
	const agents = [
		agent('morgan', { headDown: headDown('requested', 7) }),
		agent('jeb'),
		agent('edgar', { activity: 'needs-user' }),
	];
	const waiting = pulseWaiting(agents, [
		{ id: 9, at: now, slug: 'gone', kind: 'question' },
		{ id: 7, at: now - 5 * minute, slug: 'morgan', kind: 'approval' },
		{ id: 5, at: now - 30 * minute, slug: 'jeb', kind: 'approval' },
	]);
	expect(waiting.map(({ name, post, what }) => [name, what, post])).toEqual([
		['Edgar', 'needs you', undefined],
		['gone', 'question', 9],
		['Morgan', 'head-down request', 7],
		['Jeb', 'asks Yes or No', 5],
	]);
});

test('who a teammate talks to counts posts and mail apart, in both directions, but not a reply to oneself', () => {
	const seat = (slug: string) => ({ kind: 'seat' as const, slug });
	const room = { kind: 'room' as const };
	const operator = { kind: 'operator' as const };
	const pairs: [PulseLink['from'], PulseLink['to']][] = [
		[seat('carl'), room],
		[seat('carl'), seat('jeb')],
		[seat('jeb'), seat('carl')],
		[operator, seat('carl')],
		[seat('carl'), seat('carl')],
		[seat('jeb'), room],
	];
	const links = pairs.map(([from, to], id) => ({
		id,
		at: now,
		from,
		to,
		onward: [seat('mira')],
	}));
	const mails = [
		{ id: 'a', at: now, from: 'mira', to: 'carl' },
		{ id: 'b', at: now, from: 'carl', to: 'mira' },
		{ id: 'c', at: now, from: 'carl', to: 'mira' },
		{ id: 'd', at: now, from: 'jeb', to: 'mira' },
	];
	expect(talksWith('carl', links, mails)).toEqual([
		{ party: seat('mira'), posts: 0, mails: 3 },
		{ party: seat('jeb'), posts: 2, mails: 0 },
		{ party: room, posts: 1, mails: 0 },
		{ party: operator, posts: 1, mails: 0 },
	]);
	expect(talksWith('edgar', links, mails)).toEqual([]);
});

test('a held slot counts like a clock from its first second', () => {
	const clocks = [0, 7, 60, 34 * 60 + 5, 3600, 10 * 3600 + 62].map((seconds) =>
		clockText(now - seconds * 1000, now),
	);
	expect(clocks).toEqual(['00:00', '00:07', '01:00', '34:05', '1:00:00', '10:01:02']);
	expect(clockText(now + minute, now)).toBe('00:00');
});

test('ages are short', () => {
	const ages = [0, 14, 61, 47 * 60, 48 * 60].map((minutes) =>
		ageText(now - minutes * minute, now),
	);
	expect(ages).toEqual(['just now', '14m', '1h', '47h', '2d']);
	expect(ageText(now + minute, now)).toBe('just now');
});
