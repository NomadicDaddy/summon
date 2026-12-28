import { expect, test } from 'bun:test';

import { beatMinutes } from '../src/desktop/pulse-beat.ts';

test('posts and mail are counted by the minute they came in, over sixty minutes', () => {
	const now = Date.parse('2026-12-27T18:00:30Z');
	const post = (id: number, at: string) => ({
		id,
		at: Date.parse(at),
		from: { kind: 'operator' as const },
		to: { kind: 'room' as const },
		onward: [],
	});
	const mail = (id: string, at: string) => ({ id, at: Date.parse(at), from: 'a', to: 'b' });
	const minutes = beatMinutes(
		{
			links: [
				post(1, '2026-12-27T17:00:59Z'),
				post(2, '2026-12-27T17:01:00Z'),
				post(3, '2026-12-27T17:59:59Z'),
				post(4, '2026-12-27T18:00:00Z'),
			],
			mails: [mail('m1', '2026-12-27T17:59:00Z'), mail('m2', '2026-12-27T17:59:30Z')],
		},
		now,
	);
	expect(minutes).toHaveLength(60);
	expect(minutes.filter(({ mails, posts }) => posts + mails > 0)).toEqual([
		{ at: Date.parse('2026-12-27T17:01:00Z'), posts: 1, mails: 0 },
		{ at: Date.parse('2026-12-27T17:59:00Z'), posts: 1, mails: 2 },
		{ at: Date.parse('2026-12-27T18:00:00Z'), posts: 1, mails: 0 },
	]);
});
