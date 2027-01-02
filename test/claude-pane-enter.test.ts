import { afterEach, beforeEach, expect, test } from 'bun:test';

import { spendClaudeRelease } from '../src/claude-notice-release.ts';
import {
	claudeInputSubmitted,
	claudeNoticeAllowed,
	claudeTurnEventSchema,
	initializeClaudeTurn,
	observeClaudeTurn,
	reserveClaudeNotice,
} from '../src/claude-turn-state.ts';
import { markReady, saveDelivery } from '../src/mail-session.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const oldHome = process.env.SUMMON_HOME;
const oldNonce = process.env.SUMMON_NONCE;
const nonce = 'pane-enter';
let sequence = 0;
type Event = import('zod').infer<typeof claudeTurnEventSchema>;
function event(kind: Event['kind'], turn: string | null = null, draft = false, completed = false) {
	return observeClaudeTurn('alpha', nonce, 'owned-observer', {
		session: 'exact-thread',
		epoch: 1,
		sequence: ++sequence,
		kind,
		turn,
		draft,
		completed,
	});
}
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_NONCE = nonce;
	sequence = 0;
	await initializeClaudeTurn('alpha', nonce, 'exact-thread', 'owned-observer');
	await saveDelivery('alpha', {
		nonce,
		thread: 'exact-thread',
		pid: process.pid,
		state: 'unconfirmed',
		reason: '',
	});
});
afterEach(async () => {
	if (oldHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = oldHome;
	if (oldNonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = oldNonce;
	await fixture.dispose();
});

const enter = (emptyPane: boolean) => claudeInputSubmitted('alpha', nonce, () => emptyPane);
const allowed = () => claudeNoticeAllowed('alpha', nonce);

/** The sequence measured on January 1, 2027, up to the second Enter of one running turn. */
async function secondEnter(): Promise<void> {
	await markReady('alpha', nonce);
	await event('attach');
	await event('start', 'running');
	await enter(false);
	await event('submit', 'running', true);
	await enter(true);
}

test.each([true, false])(
	'a turn cleared by a second Enter releases at idle after its end, answered %s',
	async (answered) => {
		await secondEnter();
		await event('idle');
		expect(await allowed()).toBe(false);
		await event('complete', 'running', false, answered);
		expect(await allowed()).toBe(false);
		await event('idle');
		expect(await allowed()).toBe(true);
	},
);

test('more Enters on an empty pane change nothing, before or after the end', async () => {
	await secondEnter();
	await enter(true);
	await event('complete', 'running', false, true);
	await enter(true);
	await event('idle');
	expect(await allowed()).toBe(true);
});

const ended: [string, () => Promise<unknown>][] = [
	['an Enter that may submit', () => enter(false)],
	['an Enter whose write was skipped', () => claudeInputSubmitted('alpha', nonce)],
	['a paste that carries its own Enter', () => spendClaudeRelease('alpha', nonce)],
	['a native submit without a start', () => event('submit', null, true)],
	['a newer turn', () => event('start', 'newer')],
	['a compaction that is still running', () => event('compact-start', null, true)],
	['a native end', () => event('end', null, true)],
	['a lost report', () => Promise.resolve(sequence++)],
	['a new attachment', () => event('attach', null, true)],
];
test.each(ended)('after the end, %s keeps an idle report from releasing', async (_name, act) => {
	await secondEnter();
	await event('complete', 'running', false, true);
	await act();
	await event('idle');
	expect(await allowed()).toBe(false);
});

test('an idle report with text in the prompt releases nothing; a later empty one does', async () => {
	await secondEnter();
	await event('complete', 'running', false, true);
	await event('draft', null, true);
	await event('idle', null, true);
	expect(await allowed()).toBe(false);
	await event('draft');
	await event('idle');
	expect(await allowed()).toBe(true);
});

test('a release is spent: a late idle report lets no second notice follow the first', async () => {
	await secondEnter();
	await event('complete', 'running', false, true);
	await event('idle');
	await reserveClaudeNotice('alpha', nonce);
	await event('idle');
	expect(await allowed()).toBe(false);
});

test('the end of another turn is not the end of the cleared one', async () => {
	await secondEnter();
	await event('complete', 'other', false, true);
	await event('idle');
	expect(await allowed()).toBe(false);
});
