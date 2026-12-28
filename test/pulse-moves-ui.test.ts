import { expect, test } from 'bun:test';

import { measureBoardUi } from './fixtures/board-ui-harness.ts';

test('mail travels between two teammates, and a post goes on from the Room to everyone it addresses', async () => {
	const size = { height: 900, room: false, width: 1440 };
	const [seen] = await measureBoardUi('pulse-moves-renderer', 'PULSE_MOVES', [size]);
	const nothing = '0 posts, 0 mails';
	expect(seen).toEqual({
		...size,
		shown: true,
		history: nothing,
		oneMail: ['0 posts, 1 mails', nothing],
		// To the Room first, then to the other six at the same moment.
		toAll: ['1 posts, 0 mails', '6 posts, 0 mails', nothing],
		// Straight to the one answered and to the Room, then from there to the three others.
		replyToMore: ['2 posts, 0 mails', '3 posts, 0 mails', nothing],
		toNobody: ['1 posts, 0 mails', nothing],
		many: '3 posts, 3 mails',
		// Without movement: Carl, Dave, the Room, Mira and Hugo, each once.
		flashes: 5,
		still: 0,
		// Every sign there is, though nobody here rests, needs anyone or has mail (Phillip #124267).
		legend: [
			'ready',
			'busy',
			'needs you',
			'resting',
			'starting',
			'not running here',
			'not verified',
			'ended unexpectedly',
			'head-down',
			'stuck',
			'unread mail',
			'Room post',
			'mail',
			'posts and mail per minute',
		],
	});
}, 65000);
