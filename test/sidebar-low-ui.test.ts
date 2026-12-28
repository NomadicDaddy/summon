import { expect, test } from 'bun:test';

import { measureBoardUi } from './fixtures/board-ui-harness.ts';

const sizes = [
	{ height: 480, width: 760 },
	{ height: 681, width: 1008 },
	{ height: 900, width: 1440 },
];

test('in a low window the sidebar scrolls and its list keeps room for two level rows', async () => {
	const seen = await measureBoardUi(
		'sidebar-low-renderer',
		'SIDEBAR_LOW',
		sizes.map((size) => ({ ...size, room: false })),
	);
	const fine = {
		apart: true,
		beside: true,
		level: true,
		page: true,
		reached: true,
		rows: true,
		wide: false,
	};
	expect(seen.map(({ height, many, one }) => ({ height, many, one }))).toEqual(
		sizes.map(({ height }) => {
			const each = { ...fine, scrolls: height < 700 };
			return { height, many: each, one: each };
		}),
	);
}, 65000);
