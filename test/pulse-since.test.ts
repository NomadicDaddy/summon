import { expect, test } from 'bun:test';

import type { TeamActivitySpan, TeamActivityState } from '../src/desktop/team-activity-types.ts';
import type { TeamAgent } from '../src/desktop/types.ts';

import { pulseSeat } from '../src/desktop/pulse-data.ts';
import { pulseSince } from '../src/desktop/pulse-since.ts';

const now = Date.parse('2026-12-27T18:00:00Z');
const minute = 60_000;
/** A history from "state, minutes ago it began" pairs, the last one still open. */
const row = (slug: string, ...states: [TeamActivityState, number][]) => ({
	slug,
	name: slug,
	notes: [],
	spans: states.map(([state, began], index): TeamActivitySpan => ({
		state,
		from: now - began * minute,
		to: now - (states[index + 1]?.[1] ?? 0) * minute,
	})),
});

test('a state counts from where it began, through every change of task', () => {
	const since = pulseSince();
	expect(since.lasted('alice', 'busy', now)).toBeUndefined();
	since.learn([row('alice', ['busy', 300], ['ready', 60], ['busy', 42], ['busy', 5])]);
	expect(since.lasted('alice', 'busy', now)).toBe('42 min');
	expect(since.lasted('alice', 'busy', now + 60 * minute)).toBe('1 h');
});

test('a change seen while Pulse is open starts from there, and its first minute stays silent', () => {
	const since = pulseSince();
	since.lasted('alice', 'busy', now);
	expect(since.lasted('alice', 'resting', now)).toBeUndefined();
	expect(since.lasted('alice', 'resting', now + minute - 1)).toBeUndefined();
	expect(since.lasted('alice', 'resting', now + 3 * minute)).toBe('3 min');
	since.clear();
	expect(since.lasted('alice', 'resting', now + 9 * minute)).toBeUndefined();
});

test('Ready counts only from a change Pulse saw, because the history knows no turns', () => {
	const since = pulseSince();
	since.lasted('alice', 'ready', now);
	since.learn([row('alice', ['busy', 400], ['ready', 300])]);
	expect(since.lasted('alice', 'ready', now)).toBeUndefined();
	since.lasted('alice', 'busy', now);
	since.lasted('alice', 'ready', now + minute);
	expect(since.lasted('alice', 'ready', now + 4 * minute)).toBe('3 min');
});

test('the history never replaces a change that was seen', () => {
	const since = pulseSince();
	since.lasted('alice', 'busy', now);
	since.lasted('alice', 'resting', now);
	since.lasted('alice', 'busy', now);
	since.learn([row('alice', ['ready', 60], ['busy', 42])]);
	expect(since.lasted('alice', 'busy', now + 2 * minute)).toBe('2 min');
});

test('nothing is claimed for a state the history does not have, or one that is not timed', () => {
	const since = pulseSince();
	since.lasted('alice', 'resting', now);
	since.lasted('carl', 'off', now);
	since.learn([
		row('alice', ['ready', 90], ['busy', 42]),
		row('carl', ['offline', 42]),
		row('gone', ['busy', 42]),
	]);
	expect(since.lasted('alice', 'resting', now)).toBeUndefined();
	expect(since.lasted('carl', 'off', now + 90 * minute)).toBeUndefined();
});

test('the time stands beside the word and in the name, but not beside one that moves', () => {
	const agent = (fields: Partial<TeamAgent>): TeamAgent => ({
		slug: 'alice',
		name: 'Alice',
		provider: 'claude',
		cwd: 'D:/work',
		status: 'running',
		...fields,
	});
	const lasted = () => '42 min';
	const busy = pulseSeat(agent({ activity: 'busy', unreadMail: 2 }), lasted);
	expect([busy.lasted, busy.label]).toEqual(['42 min', 'Alice, Busy for 42 min, 2 unread mail']);
	const compacting = pulseSeat(agent({ nativeCompacting: true, ownedSession: true }), lasted);
	expect([compacting.lasted, compacting.label]).toEqual([undefined, 'Alice, Compacting…']);
});
