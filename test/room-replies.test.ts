import { expect, test } from 'bun:test';

import type { LocalEvent } from '../src/local-room.ts';

import { localRoomReplies } from '../src/local-room-replies.ts';

const post = (
	id: number,
	replyTo: number | null = null,
	sender: LocalEvent['sender'] = { kind: 'agent', id: 'alpha' },
	text = `Post ${id}`,
): LocalEvent => ({ id, at: '2026-12-25T00:00:00.000Z', sender, text, replyTo, source: 'local' });
const operator = { kind: 'user', id: 'operator' } as const;
const events = [
	post(1),
	post(2, 1),
	post(3, 1, operator),
	post(4, 2),
	post(5, 1, operator, ' 👍 '),
	post(6, 1, { kind: 'agent', id: 'beta' }, '👍'),
	post(7),
];
const replies = (parents: unknown) => localRoomReplies(parents, () => Promise.resolve(events));

test('direct replies are listed oldest first without the operator thumbs-up', async () => {
	expect(await replies([1, 2, 7])).toEqual({
		1: [
			{ id: 2, sender: { kind: 'agent', id: 'alpha' } },
			{ id: 3, sender: operator },
			{ id: 6, sender: { kind: 'agent', id: 'beta' } },
		],
		2: [{ id: 4, sender: { kind: 'agent', id: 'alpha' } }],
	});
	expect(await replies([])).toEqual({});
});

test('a reply that answers a question or takes it back comes whole, for the card to show', async () => {
	const answer = { ...post(2, 1, operator, 'Yes'), answer: { questionId: 1, choice: 0 } };
	const closing = {
		...post(4, 3),
		closing: { questionId: 3, kind: 'withdrawn' as const },
	};
	const read = () => Promise.resolve([post(1), answer, post(3), closing]);
	expect(await localRoomReplies([1, 3], read)).toEqual({
		1: [{ id: 2, sender: operator, decision: answer }],
		3: [{ id: 4, sender: { kind: 'agent', id: 'alpha' }, decision: closing }],
	});
});

test('an invalid parent list is refused', async () => {
	for (const value of [null, '1', [0], [1.5], ['1'], Array.from({ length: 301 }, () => 1)])
		expect(String(await replies(value).catch((error: unknown) => error))).toContain(
			'Invalid Room reply parent',
		);
});
