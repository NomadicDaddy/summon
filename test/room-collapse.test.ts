import { describe, expect, test } from 'bun:test';

import { collapsibleTo, mentionsIn } from '../src/desktop/room-collapse.ts';

type Post = Parameters<typeof collapsibleTo>[0];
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
			'Bumped `@types/node` to 24; nothing for anyone.',
			'Done. Phillip said "thanks @roger" earlier.',
			'> @carl wrote this\nAnd that is all.',
			'```\n@alice in a fence\n```',
		])
			expect(collapsibleTo(agent(text), undefined, false)).toBeNull();
		expect(collapsibleTo(agent('@roger see `@types/node`'), undefined, false)).toEqual([
			'roger',
		]);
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
