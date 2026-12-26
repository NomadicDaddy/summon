import { expect, test } from 'bun:test';

import { measureBoardUi } from './fixtures/board-ui-harness.ts';

test('an open Pulse stays through team activity and shows nobody as selected', async () => {
	const size = { height: 900, room: false, width: 1440 };
	const [seen] = await measureBoardUi('pulse-cover-renderer', 'PULSE_COVER', [size]);
	const session = { covers: false, current: 'carl', pulse: false, status: 'visible' };
	const picture = { covers: true, pulse: true, status: 'hidden' };
	expect(seen).toEqual({
		...size,
		afterActivity: picture,
		asked: picture,
		back: session,
		board: false,
		nobody: true,
		noTeammates: false,
		session,
	});
}, 65000);
