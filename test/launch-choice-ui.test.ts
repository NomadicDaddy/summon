import { expect, test } from 'bun:test';

import type { LaunchChoiceView } from '../src/desktop/launch-choice-types.ts';

import { dialogState, effortItems, modelItems } from '../src/desktop/launch-choice-model.ts';
import { measureBoardUi } from './fixtures/board-ui-harness.ts';

const now = new Date(2026, 11, 26, 12, 0).getTime();
const view: LaunchChoiceView = {
	options: {
		models: [
			{ id: 'sol', label: 'Sol', efforts: ['low', 'high', 'xhigh'] },
			{ id: 'luna', label: 'Luna', efforts: ['low', 'high'] },
		],
		efforts: ['low', 'high'],
	},
	choice: { model: 'sol', effort: 'xhigh' },
	observed: { model: 'claude-opus-5-6', effort: 'high', at: now - 20 * 60_000 },
	launch: 'one',
};

test('a restart is offered only for a change that is on offer and can be made now', () => {
	const state = (over: Partial<LaunchChoiceView>, picked = { model: 'luna', effort: 'high' }) =>
		dialogState('Carl', { ...view, ...over }, picked, now);
	expect(state({})).toMatchObject({
		observed: 'Last read: Opus 5.6, high (11:40)',
		apply: 'Restart with these',
		canApply: true,
		hint: '',
	});
	expect(state({}).note).toContain('it reads the whole conversation again');
	expect(state({}, { model: 'sol', effort: 'xhigh' }).canApply).toBe(false);
	expect(state({}, { model: 'luna', effort: 'xhigh' }).canApply).toBe(false);
	expect(state({ blocked: 'Carl holds slot B.' })).toMatchObject({
		canApply: false,
		hint: 'Carl holds slot B. A restart has to wait.',
	});
	const ended = { phase: 'ended', at: now, text: 'Ended.', previous: {} } as const;
	expect(state({ launch: null, result: ended })).toMatchObject({
		note: 'Carl starts with this from now on.',
		apply: 'Save for the next start',
		previous: { label: 'Save the previous settings', enabled: true },
	});
	expect(state({ result: { ...ended, phase: 'restarting' } })).toMatchObject({
		canApply: false,
		previous: { enabled: false },
	});
});

test('the efforts follow the model, and a saved value that is gone stays visible', () => {
	const ids = (items: { id: string | undefined }[]) => items.map(({ id }) => id);
	expect(ids(effortItems(view, 'sol'))).toEqual([undefined, 'low', 'high', 'xhigh']);
	expect(ids(effortItems(view, 'luna'))).toEqual([undefined, 'low', 'high']);
	const old = { ...view, choice: { model: 'terra' } };
	expect(modelItems(old).at(-1)).toEqual({
		id: 'terra',
		label: 'terra (no longer offered)',
		gone: true,
	});
	expect(dialogState('Carl', old, { model: 'terra', effort: 'low' }, now).canApply).toBe(false);
});

test('the dialog sends the session it showed, keeps a refusal, and gives the focus back', async () => {
	const size = { height: 900, room: false, width: 1440 };
	const [seen] = await measureBoardUi('launch-choice-renderer', 'LAUNCH_CHOICE', [size]);
	expect(seen).toEqual({
		...size,
		start: { disabled: true, focus: true },
		ready: true,
		after: { disabled: true, text: 'Waiting.' },
		refused: { picked: true, text: 'Please look again.' },
		sent: [
			{ launch: 'first', choice: { model: 'opus', effort: 'high' } },
			{ launch: 'second', choice: { model: 'opus', effort: 'low' } },
		],
		back: 'carl',
	});
}, 65000);
