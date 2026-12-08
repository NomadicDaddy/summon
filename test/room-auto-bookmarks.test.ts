import { expect, test } from 'bun:test';

import type { LocalEvent } from '../src/local-room.ts';

import { automaticMatches } from '../src/desktop/room-auto-bookmarks.ts';
import { roomNameMatcher } from '../src/desktop/room-names.ts';
import { DEFAULT_OPERATOR_IDENTITY } from '../src/operator-identity-model.ts';

const matchNames = roomNameMatcher([], { ...DEFAULT_OPERATOR_IDENTITY, aliases: ['Phil'] });
const post = (id: number, rest: Partial<LocalEvent> = {}): LocalEvent => ({
	id,
	at: '2026-12-05T00:00:00.000Z',
	replyTo: null,
	sender: { id: 'morgan', kind: 'agent' },
	source: 'local',
	text: 'A Room post',
	...rest,
});
const operator = { id: 'operator', kind: 'user' } as const;

test('bookmarks prose mentions while ignoring mentions inside Markdown code', async () => {
	const events = [
		post(8, { text: '@morgan @roger passed. The report names `@Phil` as an example.' }),
		post(9, { text: 'Example:\r\n```ts\r\n@Phil\r\n```' }),
		post(10, { text: 'Example:\n~~~text\n@Phil\n~~~\n\nHello @Phil.' }),
		post(11, { text: '🧪 ``quoted `@Phil``` still code ``' }),
		post(12, { text: '`example` https://example.test/@Phil' }),
		post(13, { text: 'An unmatched ` does not turn @Phil into code.' }),
		post(14, { text: '```text\n@Phil in an open fence' }),
	];
	const matches = await automaticMatches(
		events,
		{ mentions: 0, replies: null, sent: null },
		matchNames,
		() => Promise.resolve(undefined),
	);
	expect(matches.map(({ id }) => id)).toEqual([10, 13]);
});

test('matches only enabled future triggers, including replies to an operator reply', async () => {
	const lookups: number[] = [];
	const events = [
		post(12, { text: 'Hello @Phil.' }),
		post(13, { text: 'Hello @operators.' }),
		post(14, { text: 'Talk to Phil or @all.' }),
		post(15, { text: 'https://example.test/@Phil' }),
		post(16, { text: 'Hello @operator.' }),
		post(17, { replyTo: 6 }),
		post(18, { replyTo: 6, sender: operator, text: '@Phil, confirmed' }),
		post(19, { replyTo: 18 }),
		post(20, { text: '👍', replyTo: 18, sender: operator }),
		post(21, { replyTo: 8 }),
		post(22, { replyTo: 9 }),
	];
	const matches = await automaticMatches(
		events,
		{ mentions: 12, replies: 16, sent: 17 },
		matchNames,
		(id) => {
			lookups.push(id);
			return Promise.resolve(
				id === 6
					? post(6, { replyTo: 1, sender: operator })
					: id === 8
						? post(8)
						: undefined,
			);
		},
	);
	expect(matches.map(({ id }) => id)).toEqual([16, 17, 18, 19]);
	expect(lookups).toEqual([6, 8, 9]);
});

test('does no parent reads when replies are off or another enabled trigger matches', async () => {
	const find = (): never => {
		throw new Error('Unexpected Room lookup');
	};
	const items = [post(8, { replyTo: 7, sender: operator }), post(9, { text: '@operator' })];
	expect(
		await automaticMatches(
			items,
			{ mentions: null, replies: null, sent: null },
			matchNames,
			find,
		),
	).toEqual([]);
	const saved = await automaticMatches(
		items,
		{ mentions: 0, replies: 0, sent: 0 },
		matchNames,
		find,
	);
	expect(saved.map(({ id }) => id)).toEqual([8, 9]);
});

test('treats mirrored Telegram human posts as the operator and matches replies to them', async () => {
	const mirrored = post(8, {
		sender: { id: '42', kind: 'user' },
		source: 'telegram:42:123:456',
	});
	const reply = post(9, { replyTo: 8 });
	const find = (id: number): Promise<LocalEvent | undefined> =>
		Promise.resolve(id === mirrored.id ? mirrored : undefined);
	const sends = await automaticMatches(
		[mirrored, reply],
		{ mentions: null, replies: null, sent: 0 },
		matchNames,
		find,
	);
	const replies = await automaticMatches(
		[reply],
		{ mentions: null, replies: 0, sent: null },
		matchNames,
		find,
	);
	expect(sends.map(({ id }) => id)).toEqual([8]);
	expect(replies.map(({ id }) => id)).toEqual([9]);
});

test('uses only Messages I send for the operator’s own messages', async () => {
	const parent = post(7, { sender: operator });
	const events = [
		post(8, { replyTo: 7, sender: operator }),
		post(9, { replyTo: 7 }),
		post(10, {
			replyTo: 7,
			sender: { id: '42', kind: 'user' },
			source: 'telegram:42:123:456',
			text: 'Hello @Phil.',
		}),
		post(11, { text: 'Hello @Phil.' }),
	];
	const find = (id: number): Promise<LocalEvent | undefined> =>
		Promise.resolve(id === parent.id ? parent : undefined);
	const rules = { mentions: 0, replies: 0, sent: null };
	const withSentOff = await automaticMatches(events, rules, matchNames, find);
	const withSentOn = await automaticMatches(events, { ...rules, sent: 8 }, matchNames, find);

	expect(withSentOff.map(({ id }) => id)).toEqual([9, 11]);
	expect(withSentOn.map(({ id }) => id)).toEqual([9, 10, 11]);
});
