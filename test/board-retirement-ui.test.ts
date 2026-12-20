import { expect, test } from 'bun:test';

import { measureBoardUi } from './fixtures/board-ui-harness.ts';

test('Board retirement warning, paged search and Jump use the existing Board UI', async () => {
	const cases = [
		{ width: 2250, height: 1309, room: false },
		{ width: 1440, height: 900, room: true },
	];
	const reports = await measureBoardUi('board-retirement-renderer', 'BOARD_RETIREMENT', cases);
	expect(reports).toEqual(
		cases.map((viewport) => ({
			...viewport,
			warning: true,
			hiddenAtFirst: true,
			continuedEmptyPage: true,
			foundWithEvidence: true,
			readOnly: true,
			jump: true,
		})),
	);
}, 75000);
