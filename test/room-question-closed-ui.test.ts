import { expect, test } from 'bun:test';

import { measureBoardUi } from './fixtures/board-ui-harness.ts';

test('a question that was taken back says so, and asks for nothing', async () => {
	const size = { height: 1400, room: true, width: 1440 };
	const [seen] = await measureBoardUi('room-question-closed-renderer', 'ROOM_CLOSED', [size]);
	const closed = { controls: [], focused: false, gold: false };
	const late = [
		"Your answer wasn't saved, because edgar has withdrawn this question.",
		'Withdrawn by edgar at TIME: It restarted by itself. · #12',
	];
	expect(seen).toEqual({
		...size,
		cards: {
			1: {
				...closed,
				heading: 'Approval withdrawn',
				links: ['#2'],
				status: ['Withdrawn by edgar at TIME: The version has a fault. · #2'],
			},
			3: {
				...closed,
				heading: 'Question settled',
				links: ['#4'],
				status: ["Settled by steward on Jan 5 at TIME: Answered in Steward's window. · #4"],
			},
			5: {
				...closed,
				heading: 'Approval withdrawn',
				links: ['#7', '#6'],
				status: [
					'Withdrawn by edgar at TIME: A newer version is ready. · #7',
					'Replaced by #6',
				],
			},
			9: {
				...closed,
				controls: ['Compass|true'],
				heading: 'Question withdrawn',
				links: ['#13'],
				status: ['Withdrawn by edgar at TIME: It has a name now. · #13'],
			},
			10: {
				controls: ['Your answer', 'Yes', 'No'],
				focused: false,
				gold: true,
				heading: 'Approval requested',
				links: [],
				status: [],
			},
		},
		kept: late,
		refused: {
			...closed,
			focused: true,
			heading: 'Approval withdrawn',
			links: ['#12'],
			status: late,
		},
	});
}, 65000);
