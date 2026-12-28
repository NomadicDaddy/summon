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

test('right after a restart nothing is said to wait, and the new answer is the last one read', () => {
	const saved = { model: 'sol', effort: 'xhigh' };
	const other = { model: 'luna', effort: 'high' };
	const blocked = 'Carl is in the middle of a turn.';
	const wait = `${blocked} A restart has to wait.`;
	// The check found this answer a few seconds after it was given.
	const answer = { model: 'claude-fable-5-2', effort: 'low', at: now - 3000 };
	const confirmed = { phase: 'confirmed', at: now, text: 'Confirmed.', answer } as const;
	const state = (over: Partial<LaunchChoiceView>, picked: typeof saved = saved) =>
		dialogState('Carl', { ...view, blocked, result: confirmed, ...over }, picked, now);
	expect(state({})).toMatchObject({
		observed: 'Last read: Fable 5.2, low (11:59)',
		hint: '',
		canApply: false,
	});
	// Another pick has to wait for the turn, and so does the way back.
	expect(state({}, other)).toMatchObject({ hint: wait, canApply: false });
	const waiting = { phase: 'waiting', at: now, text: 'Waiting.', previous: {} } as const;
	expect(state({ result: waiting })).toMatchObject({
		observed: 'Last read: Opus 5.6, high (11:40)',
		hint: wait,
		previous: { enabled: false },
	});
	const problem = 'No list.';
	expect(state({ options: { ...view.options, problem } }).hint).toBe(problem);
	// An answer that didn't confirm counts as well, until something newer is read.
	expect(state({ result: { ...confirmed, phase: 'different' } }).observed).toContain('Fable 5.2');
	// Newer than the answer is enough, also when it was read before the check found that answer.
	const newer = { model: 'claude-opus-5-6', effort: 'medium', at: now - 1000 };
	expect(state({ observed: newer }).observed).toBe('Last read: Opus 5.6, medium (11:59)');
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
