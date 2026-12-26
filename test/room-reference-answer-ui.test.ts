import { expect, test } from 'bun:test';

import { measureBoardUi } from './fixtures/board-ui-harness.ts';

test('a message opened on its own can be answered and replied to', async () => {
	const size = { height: 900, room: false, width: 1440 };
	const [seen] = await measureBoardUi('room-reference-answer-renderer', 'ROOM_ANSWER', [size]);
	const decided = { buttons: ['Close', 'Reply'], status: 'You answered: Yes · #311' };
	expect(seen).toEqual({
		...size,
		again: decided,
		answered: { buttons: ['Close', 'Reply'], status: 'You answered: No · #31' },
		asked: { buttons: ['Close', 'Yes', 'No', 'Reply'], status: '' },
		decided,
		reply: { closed: true, keyboard: true, label: 'Replying to #40', room: true },
		sent: [
			{ answer: 20, choice: 0 },
			{ body: 'Yes, go on', replyTo: 40 },
		],
	});
}, 65000);
