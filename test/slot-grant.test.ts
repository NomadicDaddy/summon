import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { deliverClaudeChannelNotice } from '../src/claude-channel-delivery.ts';
import {
	claudeTurn,
	initializeClaudeTurn,
	observeClaudeTurn,
	pathFor,
	reserveClaudeNotice,
} from '../src/claude-turn-state.ts';
import { setCommunicationPause } from '../src/communication-state.ts';
import { saveHeadDown, sessionHeartbeat } from '../src/head-down-model.ts';
import { setHibernation } from '../src/hibernation.ts';
import { sendHuman } from '../src/local-room-access.ts';
import { atomicWrite, locked, optionalText } from '../src/mail-files.ts';
import { sendMessage } from '../src/mailbox.ts';
import { NotificationNotSentError } from '../src/notification-delivery.ts';
import { saveOperatorView } from '../src/operator-view.ts';
import { deliverSlotGrant } from '../src/slot-grant-notice.ts';
import { currentSlotRequest } from '../src/slot-grant.ts';
import { newRecord, saveAgent } from '../src/store.ts';
import { createWakeCoordinator } from '../src/wake-coordinator.ts';
import { wakeErrors } from '../src/wake-errors.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const nonce = 'test-launch';
const previousHome = process.env.SUMMON_HOME;
const allowed = () => Promise.resolve(true);
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await saveAgent('steward', {
		...newRecord('steward', fixture.root, 'claude'),
		memberType: 'pm',
	});
	await initializeActivity('steward', nonce);
});

afterEach(async () => {
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	await fixture.dispose();
});

async function request(work = 'Run the focused gate') {
	expect((await fixture.run(['--slot-grant', 'request', work], 'alpha')).code).toBe(0);
	const current = await currentSlotRequest('alpha');
	if (!current) throw new Error('Missing fixture request');
	return current;
}

async function issue(id: string, actor = 'steward') {
	return fixture.run(['--slot-grant', 'issue', 'alpha', id, 'C'], actor);
}

test('one authenticated grant reaches the matching head-down launch without consuming Room', async () => {
	const { id } = await request();
	await saveHeadDown('alpha', {
		id: randomUUID(),
		nonce,
		phase: 'active',
		goal: 'Fixture head-down',
		completion: 'Return to Normal',
		questionId: 1,
	});
	await sessionHeartbeat('alpha', nonce);
	const room = await sendHuman('@alpha Ordinary Room work remains queued.');
	// Text that resembles a grant cannot reach the dedicated input path.
	await sendHuman(`@alpha Summon work slot A grant for request ${id}`);
	const sent: string[] = [];
	const tick = createWakeCoordinator(
		'alpha',
		nonce,
		async (text, revalidate, afterReservation) => {
			expect(await revalidate?.()).toBe(true);
			expect(await afterReservation?.()).toBe(true);
			sent.push(text);
		},
		() => true,
		allowed,
		{ noticeAllowed: allowed },
	);
	await tick();
	expect(sent).toEqual([]);
	expect((await issue(id)).code).toBe(0);
	await tick();
	expect((await issue(id)).code).toBe(1);
	await tick();
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain(`slot C grant for request ${id}`);
	expect(await optionalText(join(fixture.records, 'runtime/alpha/room.cursor'))).toBeUndefined();
	expect((await fixture.run(['--room', 'show', String(room.id)], 'alpha')).out).toContain(
		'Ordinary Room work remains queued.',
	);
	expect((await fixture.run(['--slot-grant', 'status'], 'alpha')).out).toContain('submitted');
});

test('wrong requester, seat, request, and launch cannot issue or deliver grants', async () => {
	const { id } = await request();
	expect((await issue(id, 'beta')).code).toBe(1);
	expect((await issue(id, 'alpha')).code).toBe(1);
	expect((await issue(id, '')).code).toBe(1);
	expect((await issue(randomUUID())).code).toBe(1);
	expect((await issue(id)).code).toBe(0);
	const send = () => Promise.reject(new Error('A mismatched seat must never submit'));
	expect(await deliverSlotGrant('beta', nonce, send, allowed)).toBe(false);
	await initializeActivity('alpha', 'replacement-launch');
	expect(await deliverSlotGrant('alpha', nonce, send, allowed)).toBe(false);
	expect(await deliverSlotGrant('alpha', 'replacement-launch', send, allowed)).toBe(false);
	expect((await issue(id)).code).toBe(1);
});

test('slot-grant status shows only the calling launch’s request', async () => {
	const prior = await request();
	await initializeActivity('alpha', 'replacement-launch');
	const opts = { SUMMON_NONCE: 'replacement-launch' };
	expect((await fixture.run(['--slot-grant', 'request', 'New work'], 'alpha', opts)).code).toBe(
		0,
	);
	const replacement = await currentSlotRequest('alpha');
	if (!replacement) throw new Error('Missing replacement request');
	expect(replacement.id).not.toBe(prior.id);
	expect((await issue(replacement.id)).code).toBe(0);
	const stale = await fixture.run(['--slot-grant', 'status'], 'alpha');
	expect(stale.code).toBe(1);
	expect(stale.out).not.toContain(replacement.id);
	const current = await fixture.run(['--slot-grant', 'status'], 'alpha', opts);
	expect(current.code).toBe(0);
	expect(current.out).toContain(replacement.id);
});

test('invalid grant inventory keeps ordinary mail moving and records recovery', async () => {
	const path = join(fixture.records, 'runtime/alpha/slot-grant.json');
	await atomicWrite(path, '{invalid');
	await sendMessage('beta', 'alpha', 'ordinary work');
	const sent: string[] = [];
	const tick = createWakeCoordinator(
		'alpha',
		nonce,
		(text) => {
			sent.push(text);
			return Promise.resolve();
		},
		() => true,
		allowed,
		{ noticeAllowed: allowed },
	);
	await tick();
	expect(sent.join('\n')).toContain('new mailbox');
	expect(sent.join('\n')).not.toContain('work slot');
	const error = (await wakeErrors('alpha')).find(({ stage }) => stage === 'slot grant inventory');
	expect(error?.certainty).toBe('not-sent');
	await atomicWrite(
		path,
		JSON.stringify({ id: randomUUID(), requester: 'alpha', nonce, work: 'Fixture work' }),
	);
	await tick();
	const recovered = (await wakeErrors('alpha')).find(
		({ stage }) => stage === 'slot grant inventory',
	);
	expect(recovered?.recoveredByNonce).toBe(nonce);
});

test.each(['provider', 'operator', 'halt', 'rest', 'hibernation', 'receiver'] as const)(
	'%s holds the grant without consuming it',
	async (gate) => {
		const { id } = await request();
		expect((await issue(id)).code).toBe(0);
		if (gate === 'operator') await saveOperatorView('alpha');
		if (gate === 'halt') await setCommunicationPause(true);
		if (gate === 'rest') expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
		if (gate === 'hibernation') await setHibernation('alpha', true);
		expect(
			await deliverSlotGrant(
				'alpha',
				nonce,
				() => Promise.reject(new Error('A held grant must never submit')),
				() => Promise.resolve(gate !== 'receiver'),
				() => Promise.resolve(gate !== 'provider'),
			),
		).toBe(false);
		expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('pending');
	},
);

test('withdrawal at the input boundary cannot be overwritten by an unsent retry', async () => {
	const { id } = await request();
	expect((await issue(id)).code).toBe(0);
	expect(
		await deliverSlotGrant(
			'alpha',
			nonce,
			async (_text, _before, afterReservation) => {
				expect(await afterReservation?.()).toBe(true);
				expect(
					(await fixture.run(['--slot-grant', 'withdraw', 'alpha', id], 'steward')).code,
				).toBe(0);
				expect(await afterReservation?.()).toBe(false);
				throw new NotificationNotSentError('Fixture withheld input.');
			},
			allowed,
		),
	).toBe(false);
	expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('withdrawn');
	expect((await issue(id)).code).toBe(1);
});

test('definitely unsent grants retry and uncertain input never repeats', async () => {
	const { id } = await request();
	expect((await issue(id)).code).toBe(0);
	expect(
		await deliverSlotGrant(
			'alpha',
			nonce,
			() => Promise.reject(new NotificationNotSentError('Fixture preflight refused.')),
			allowed,
		),
	).toBe(false);
	expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('pending');
	const uncertain = () => Promise.reject(new Error('Unknown fixture outcome'));
	const failure = await deliverSlotGrant('alpha', nonce, uncertain, allowed).catch(
		(error: unknown) => error,
	);
	expect(failure).toBeInstanceOf(Error);
	expect((failure as Error).message).toBe('Unknown fixture outcome');
	expect(await deliverSlotGrant('alpha', nonce, uncertain, allowed)).toBe(false);
	expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('attempted');
});

const observeClaude = (
	kind: 'attach' | 'idle' | 'start',
	sequence: number,
	turn: string | null = null,
) =>
	observeClaudeTurn('alpha', nonce, 'fixture-observer', {
		session: 'fixture-thread',
		epoch: 1,
		sequence,
		kind,
		turn,
		draft: false,
		completed: false,
	});

async function idleClaude(): Promise<void> {
	await initializeClaudeTurn('alpha', nonce, 'fixture-thread', 'fixture-observer');
	await observeClaude('attach', 1);
	await observeClaude('idle', 2);
}

test('a withdrawal while the Claude turn lock is held prevents provider input', async () => {
	const { id } = await request();
	expect((await issue(id)).code).toBe(0);
	await idleClaude();
	let sends = 0;
	const result = await deliverSlotGrant(
		'alpha',
		nonce,
		async (_text, _before, current) => {
			const reserved = await reserveClaudeNotice('alpha', nonce);
			let pending: Promise<unknown> | undefined;
			await locked(`${pathFor('alpha', nonce)}.lock`, async () => {
				pending = reserved
					.submit(() => {
						sends++;
						return Promise.resolve();
					}, current)
					.catch((error: unknown) => error);
				expect(
					(await fixture.run(['--slot-grant', 'withdraw', 'alpha', id], 'steward')).code,
				).toBe(0);
			});
			const outcome = await pending;
			if (!(outcome instanceof NotificationNotSentError))
				throw new Error('Expected the grant to be withheld.');
			await reserved();
			throw outcome;
		},
		allowed,
	);
	expect(result).toBe(false);
	expect(sends).toBe(0);
	expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('withdrawn');
});

test('a stalled Claude channel frees the turn lock without replaying the grant', async () => {
	const { id } = await request();
	expect((await issue(id)).code).toBe(0);
	await idleClaude();
	const writeStarted = Promise.withResolvers<undefined>();
	const write = Promise.withResolvers<undefined>();
	let sends = 0;
	const deliver = () =>
		deliverSlotGrant(
			'alpha',
			nonce,
			(_text, _before, current) =>
				deliverClaudeChannelNotice(
					'alpha',
					nonce,
					() => {
						sends++;
						writeStarted.resolve(undefined);
						return write.promise;
					},
					current,
				),
			allowed,
		);
	const outcome = deliver().catch((error: unknown) => error);
	try {
		await writeStarted.promise;
		const trace = observeClaude('start', 3, 'next-turn');
		expect(await outcome).toBeInstanceOf(Error);
		await trace;
		expect((await claudeTurn('alpha', nonce))?.turn).toBe('next-turn');
		expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('attempted');
		expect(await deliver()).toBe(false);
		expect(sends).toBe(1);
	} finally {
		write.resolve(undefined);
	}
});
