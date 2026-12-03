import { describe, expect, test } from 'bun:test';

import { collapsibleTo as foldPost, mentionsIn } from '../src/desktop/room-collapse.ts';
import { roomFoldRecipients } from '../src/desktop/room-names.ts';

type Post = Parameters<typeof foldPost>[0];
const roster = [
	{ name: 'Alice', slug: 'alice' },
	{ name: 'Carl', slug: 'carl' },
	{ name: 'Morticia', slug: 'morticia' },
	{ name: 'Roger Reviewer', slug: 'roger' },
	{ name: 'Steward', slug: 'steward' },
];
const recipients = roomFoldRecipients(roster);
const collapsibleTo = (
	post: Post,
	replyToOperator: boolean | undefined,
	forUser: boolean,
	resolve = recipients,
): string[] | null => foldPost(post, replyToOperator, forUser, resolve);
const agent = (text: string, extra: Partial<Post> = {}): Post => ({
	replyTo: null,
	sender: { id: 'carl', kind: 'agent' },
	text,
	...extra,
});

describe('mentionsIn', () => {
	test('lists each mentioned name once, lower-cased, in first-seen order', () => {
		expect(mentionsIn('@morticia @roger Thanks, @Morticia.')).toEqual(['morticia', 'roger']);
	});

	test('drops trailing punctuation and ignores addresses and doubled signs', () => {
		expect(mentionsIn('ask @steward. mail jimmy@example.com or @@x')).toEqual(['steward']);
	});
});

describe('collapsibleTo', () => {
	test('a teammate post addressed only to teammates folds to those names', () => {
		expect(collapsibleTo(agent('@morticia @roger Thanks, taken.'), undefined, false)).toEqual([
			'morticia',
			'roger',
		]);
	});

	test('a CLI notice addressed to a teammate folds too', () => {
		const notice = agent('aidd run finished ... @steward', {
			sender: { id: 'CLI', kind: 'cli' },
		});
		expect(collapsibleTo(notice, undefined, false)).toEqual(['steward']);
	});

	test('ignores unregistered words and keeps the first mention of each registered slug', () => {
		expect(
			collapsibleTo(agent('@layer @supports @media @types/node'), undefined, false),
		).toBeNull();
		expect(
			collapsibleTo(agent('@Roger Reviewer, @layer @MORTICIA @roger.'), undefined, false),
		).toEqual(['roger', 'morticia']);
		expect(
			collapsibleTo(
				agent('@roger.variant @roger/path roger@example.test @@roger'),
				undefined,
				false,
			),
		).toBeNull();
	});

	test('a roster addition and removal change the same post in both directions', () => {
		const post = agent('@newcomer');
		const upcoming = roomFoldRecipients([...roster, { name: 'Newcomer', slug: 'newcomer' }]);
		expect(collapsibleTo(post, undefined, false)).toBeNull();
		expect(collapsibleTo(post, undefined, false, upcoming)).toEqual(['newcomer']);
		expect(collapsibleTo(post, undefined, false, roomFoldRecipients(roster))).toBeNull();
	});

	test('an ambiguous display name addresses nobody in either roster order', () => {
		const members = [
			{ name: 'Shared Name', slug: 'first' },
			{ name: 'shared name', slug: 'second' },
		];
		for (const agents of [members, [...members].reverse()]) {
			const fold = roomFoldRecipients(agents);
			expect(collapsibleTo(agent('@Shared Name'), undefined, false, fold)).toBeNull();
			expect(collapsibleTo(agent('@Shared Name @second'), undefined, false, fold)).toEqual([
				'second',
			]);
		}
	});

	test("a member's slug wins over another member's display name in either order", () => {
		const members = [
			{ name: 'Actual Name', slug: 'name' },
			{ name: 'Name', slug: 'alias' },
		];
		for (const agents of [members, [...members].reverse()]) {
			const fold = roomFoldRecipients(agents);
			expect(collapsibleTo(agent('@NAME @Actual Name'), undefined, false, fold)).toEqual([
				'name',
			]);
		}
	});

	test('a post naming the operator, everyone, a group or Phillip stays open', () => {
		for (const text of [
			'@roger @operator see this',
			'@all restart',
			'@phillip and @roger',
			'@online please check in',
			'@offline you missed #67380',
		])
			expect(collapsibleTo(agent(text), undefined, false)).toBeNull();
	});

	test('names in code, quotes or quoted text address nobody (Morticia #67874)', () => {
		for (const text of [
			'The code uses `@steward` as a fixture string.',
			'Done. Phillip said "thanks @roger" earlier.',
			'> @carl wrote this\nAnd that is all.',
			'```\n@alice in a fence\n```',
		])
			expect(collapsibleTo(agent(text), undefined, false)).toBeNull();
		expect(collapsibleTo(agent('@roger see `@steward`'), undefined, false)).toEqual(['roger']);
	});

	test('the operator or a team address named anywhere keeps a post open, even quoted', () => {
		for (const text of [
			'@roger Phillip said "ask @operator first".',
			'@roger see `@phillip`',
			'@roger the rule says "@all restart" here.',
			'@carl\n> @online check in',
			'@alice see `@offline`',
		])
			expect(collapsibleTo(agent(text), undefined, false)).toBeNull();
	});

	test('a post with no mention stays open (Phillip, in console)', () => {
		expect(
			collapsibleTo(agent('PASS at source scope for 6ff0580.'), undefined, false),
		).toBeNull();
	});

	test("the operator's own posts, questions and for-you posts stay open", () => {
		const own = agent('@roger please look', { sender: { id: 'operator', kind: 'user' } });
		expect(collapsibleTo(own, undefined, false)).toBeNull();
		const question = agent('@roger may I?', {
			question: { allowFreeform: false, choices: ['Yes', 'No'], kind: 'approval' },
		});
		expect(collapsibleTo(question, undefined, false)).toBeNull();
		expect(collapsibleTo(agent('@roger note'), undefined, true)).toBeNull();
	});

	test("a reply folds only when the post it answers is loaded and isn't the operator's", () => {
		const reply = agent('@roger taken', { replyTo: 12 });
		expect(collapsibleTo(reply, false, false)).toEqual(['roger']);
		expect(collapsibleTo(reply, true, false)).toBeNull();
		expect(collapsibleTo(reply, undefined, false)).toBeNull();
	});
});
