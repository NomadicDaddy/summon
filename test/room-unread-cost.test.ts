import { expect, spyOn, test } from 'bun:test';
import * as markdown from 'mdast-util-from-markdown';

import type { LocalEvent } from '../src/local-room.ts';

import { firstAfter, ownPosts, unreadByOthers } from '../src/local-room-unread.ts';
import { addressableText } from '../src/room-address.ts';

function post(id: number, author: string, kind: 'agent' | 'user' = 'agent'): LocalEvent {
	return {
		id,
		source: 'local',
		sender: { kind, id: author },
		text: `post ${id}`,
		replyTo: null,
		at: new Date(id * 1000).toISOString(),
	};
}

// The ids have gaps, as a retained history can.
const history = [
	post(2, 'alpha'),
	post(5, 'beta'),
	post(6, 'alpha', 'user'),
	post(9, 'alpha'),
	post(12, 'beta'),
];

test('unread posts begin after the cursor and leave out the ones the reader wrote', () => {
	expect(unreadByOthers(history, 'alpha', 0).map(({ id }) => id)).toEqual([5, 6, 12]);
	expect(unreadByOthers(history, 'alpha', 5).map(({ id }) => id)).toEqual([6, 12]);
	expect(unreadByOthers(history, 'beta', 7).map(({ id }) => id)).toEqual([9]);
	expect(unreadByOthers(history, 'alpha', 12)).toEqual([]);
	expect(unreadByOthers([], 'alpha', 0)).toEqual([]);
});

test('a cursor between two ids, before the first and after the last finds its place', () => {
	expect([0, 2, 3, 5, 11, 12, 99].map((after) => firstAfter(history, after))).toEqual([
		0, 1, 1, 2, 4, 5, 5,
	]);
});

test('own posts are the ones the agent wrote, not a person of the same name', () => {
	const own = ownPosts(history, 'alpha');
	expect([2, 5, 6, 9, 12, 100].filter((id) => own.has(id))).toEqual([2, 9]);
	expect(ownPosts([...history, post(100, 'alpha')], 'alpha').has(100)).toBe(true);
});

test('a text reads the same the second time, and after many others', () => {
	const text = 'Ask @alpha.\n> @beta said so\n`@gamma` and "@delta"';
	const first = addressableText(text);
	expect(first).toContain('@alpha');
	for (const name of ['@beta', '@gamma', '@delta']) expect(first).not.toContain(name);
	expect(addressableText(text)).toBe(first);
	for (let index = 0; index < 5000; index++) addressableText(`other ${index}`);
	expect(addressableText(text)).toBe(first);
	expect(addressableText('')).toBe('');
});

test('a text with code is taken apart once, however often it is checked', () => {
	const parse = spyOn(markdown, 'fromMarkdown');
	try {
		const texts = [1, 2, 3].map((index) => `Ask @alpha about \`count ${index}\`.`);
		for (let check = 0; check < 50; check++) for (const text of texts) addressableText(text);
		expect(parse).toHaveBeenCalledTimes(texts.length);
	} finally {
		parse.mockRestore();
	}
});
