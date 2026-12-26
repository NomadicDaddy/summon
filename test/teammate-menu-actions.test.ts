import { expect, test } from 'bun:test';

import type { TeamAgent } from '../src/desktop/types.ts';

import { teammateMenuActions } from '../src/desktop/teammate-menu-actions.ts';

const member: TeamAgent = {
	slug: 'river',
	name: 'River',
	provider: 'codex',
	cwd: '/fixture',
	status: 'offline',
};

test('offers session actions according to the clicked teammate, including unverified Stop', () => {
	expect(teammateMenuActions(member, false, undefined).map(({ label }) => label)).toEqual([
		'Summon',
		'Hibernate',
		'Can Approve Heads-down',
		'Model and Effort…',
	]);
	const kilo = teammateMenuActions({ ...member, provider: 'kilo' }, false, undefined);
	expect(kilo.map(({ id }) => id)).toEqual(['start', 'hibernate', 'delegate']);
	expect(teammateMenuActions({ ...member, status: 'stopped' }, false, undefined)[0]?.label).toBe(
		'Resume',
	);
	expect(
		teammateMenuActions({ ...member, status: 'hibernated' }, false, undefined)[0]?.label,
	).toBe('Unhibernate');
	const running = {
		...member,
		status: 'running',
		ownedSession: true,
		stopUnverified: true,
	} as const;
	const actions = teammateMenuActions(running, false, undefined);
	expect(actions.map(({ id }) => id)).toEqual([
		'hibernate',
		'pause',
		'delegate',
		'model',
		'stop',
	]);
	expect(actions.at(-1)).toMatchObject({
		id: 'stop',
		label: 'Stop unverified',
		disabled: true,
	});
});

test('an unselected teammate never inherits the selected conversation hold', () => {
	const running = { ...member, status: 'running', ownedSession: true } as const;
	const pause = { paused: true, manual: true };
	const awaiting = teammateMenuActions(running, true, undefined).find(({ id }) => id === 'pause');
	expect(awaiting).toMatchObject({ label: 'Hold Interruptions', disabled: true });
	expect(awaiting?.checked).toBeUndefined();
	const unselected = teammateMenuActions(running, false, pause).find(({ id }) => id === 'pause');
	expect(unselected).toMatchObject({ label: 'Hold Interruptions', disabled: true });
	expect(unselected?.checked).toBeUndefined();
	expect(
		teammateMenuActions(running, true, pause).find(({ id }) => id === 'pause'),
	).toMatchObject({
		label: 'Hold Interruptions',
		checked: true,
		disabled: false,
	});
	expect(
		teammateMenuActions(running, true, { paused: false, manual: false }).find(
			({ id }) => id === 'pause',
		),
	).toMatchObject({ label: 'Hold Interruptions', checked: false, disabled: false });
	const elsewhere = { ...member, status: 'elsewhere' } as const;
	expect(teammateMenuActions(elsewhere, false, pause).map(({ id }) => id)).toEqual([
		'hibernate',
		'delegate',
		'model',
	]);
});
