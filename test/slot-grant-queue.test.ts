import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { initializeActivity } from '../src/agent-activity.ts';
import { readBoard } from '../src/board.ts';
import { saveHeadDown, sessionHeartbeat } from '../src/head-down-model.ts';
import { sendHuman } from '../src/local-room-access.ts';
import { localHead, localRoomPath } from '../src/local-room.ts';
import { atomicWrite, locked, optionalText } from '../src/mail-files.ts';
import { startMailWatcher } from '../src/mail-watcher.ts';
import { RECEIVER_FALLBACK_MS } from '../src/receiver-cadence.ts';
import { deliverSlotGrant } from '../src/slot-grant-notice.ts';
import { currentSlotRequest } from '../src/slot-grant.ts';
import { newRecord, saveAgent } from '../src/store.ts';
import { latestWakeDecision } from '../src/wake-decision.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const previousHome = process.env.SUMMON_HOME;
const nonce = 'test-launch';
const source = 'a'.repeat(40);
const permitted = () => Promise.resolve(true);
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let stop: (() => Promise<void>) | undefined;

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
	await stop?.();
	stop = undefined;
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	await fixture.dispose();
});

async function headDown(name: string) {
	await saveHeadDown(name, {
		id: randomUUID(),
		nonce,
		phase: 'active',
		goal: 'Wait for the fixture slot',
		completion: 'Finish the fixture',
		questionId: 1,
	});
	await sessionHeartbeat(name, nonce);
}

async function request(name: string) {
	const title = `Work for ${name}`;
	const created = await fixture.run([
		'--board',
		'create',
		JSON.stringify({ title, project: 'fixture', owner: name, state: 'doing' }),
	]);
	expect(created).toMatchObject({ code: 0 });
	const card = (await readBoard()).items.find((item) => item.title === title);
	if (!card) throw new Error('Fixture Board card was not created.');
	await headDown(name);
	const result = await fixture.run(['--slot-grant', 'request', title, '--card', card.id], name);
	expect(result).toMatchObject({ code: 0 });
	const request = await currentSlotRequest(name);
	if (!request) throw new Error('Fixture request was not recorded.');
	return { ...request, card };
}

async function rank(cardIds: string[], revision?: number, actor = 'steward') {
	return fixture.run(
		[
			'--slot-grant',
			'order',
			JSON.stringify({
				boardRevision: revision ?? (await readBoard()).revision,
				entries: cardIds.map((cardId) => ({ cardId, reason: 'Fixture order' })),
			}),
		],
		actor,
	);
}

function issue(request: { requester: string; id: string }, ...options: string[]) {
	return fixture.run(
		['--slot-grant', 'issue', request.requester, request.id, 'C', ...options],
		'steward',
	);
}

test('rank follows Steward order across concurrent issues and advisory grants admit only one lease', async () => {
	const alpha = await request('alpha');
	const beta = await request('beta');
	expect(await rank([beta.card.id, alpha.card.id])).toMatchObject({ code: 0 });
	const queue = await fixture.run(['--slot-grant', 'queue'], 'steward');
	expect(queue.code).toBe(0);
	expect(queue.out.indexOf(beta.id)).toBeLessThan(queue.out.indexOf(alpha.id));
	const lowerRank = await issue(alpha);
	expect(lowerRank.code).toBe(1);
	expect(lowerRank.error).toContain('higher-ranked');
	const attempts = await Promise.all([issue(beta), issue(beta)]);
	expect(attempts.map(({ code }) => code).sort()).toEqual([0, 1]);
	expect(await issue(alpha)).toMatchObject({ code: 0 });
	const first = await currentSlotRequest('alpha');
	expect(first?.grant?.state).toBe('pending');
	const acquires = await Promise.all(
		['alpha', 'beta'].map((seat) =>
			fixture.run(['--slot', 'acquire', 'C', `run-${seat}`, source], seat),
		),
	);
	expect(acquires.map(({ code }) => code).sort()).toEqual([0, 1]);
	expect(acquires.find(({ code }) => code === 1)?.error).toContain('exit is unverified');
	const status = await fixture.run(['--slot', 'status'], 'alpha');
	expect(status.out).toContain('unverified');
}, 20000);

test('rank publication rejects stale revision and untrusted actors, and a changed card cannot be issued', async () => {
	const alpha = await request('alpha');
	const beta = await request('beta');
	const staleOrder = await rank([alpha.card.id], 0);
	expect(staleOrder.code).toBe(1);
	expect(staleOrder.error).toContain('Board changed');
	expect(await rank([alpha.card.id], undefined, 'alpha')).toMatchObject({ code: 1 });
	expect(await rank([alpha.card.id])).toMatchObject({ code: 0 });
	const unranked = await issue(alpha);
	expect(unranked.code).toBe(1);
	expect(unranked.error).toContain('unranked');
	expect(await rank([alpha.card.id, beta.card.id])).toMatchObject({ code: 0 });
	expect(
		await fixture.run([
			'--board',
			'update',
			alpha.card.id,
			String(alpha.card.revision),
			JSON.stringify({ owner: 'beta' }),
		]),
	).toMatchObject({ code: 0 });
	const queue = await fixture.run(['--slot-grant', 'queue'], 'steward');
	expect(queue.out).toContain('changed owner');
	expect(await issue(alpha, '--override', 'Timing run')).toMatchObject({ code: 1 });
	expect(await issue(beta)).toMatchObject({ code: 0 });
}, 20000);

test('rank override is attributable and preserves held slots and current launches', async () => {
	const alpha = await request('alpha');
	const beta = await request('beta');
	expect(await rank([alpha.card.id, beta.card.id])).toMatchObject({ code: 0 });
	expect(await issue(beta, '--override', 'Short build')).toMatchObject({ code: 0 });
	const grant = await currentSlotRequest('beta');
	expect(grant?.grant?.rankOverride).toMatchObject({ actor: 'steward', reason: 'Short build' });
	expect(await fixture.run(['--slot', 'acquire', 'C', 'run-beta', source], 'beta')).toMatchObject(
		{ code: 0 },
	);
	const held = await issue(alpha, '--override', 'Timing run');
	expect(held.code).toBe(1);
	expect(held.error).toContain('is held');
	await initializeActivity('alpha', 'replacement');
	const replaced = await issue(alpha, '--override', 'Timing run');
	expect(replaced.code).toBe(1);
	expect(replaced.error).toContain('No matching');
}, 20000);

test('the receiver delivers from the exact grant file while ordinary E9 grant text stays queued', async () => {
	const alpha = await request('alpha');
	expect(await rank([alpha.card.id])).toMatchObject({ code: 0 });
	await atomicWrite(join(fixture.records, 'runtime/alpha', `${nonce}.ready`), nonce);
	await sendHuman(`@alpha Slot C grant for request ${alpha.id}`);
	const sent: string[] = [];
	const watchedAt = performance.now();
	stop = await startMailWatcher(
		'alpha',
		nonce,
		async (text, revalidate) => {
			expect(await revalidate?.()).toBe(true);
			sent.push(text);
		},
		{ noticeAllowed: permitted },
	);
	for (let i = 0; i < 100 && !(await latestWakeDecision('alpha', nonce)); i++)
		await Bun.sleep(20);
	expect(await latestWakeDecision('alpha', nonce)).toBeDefined();
	expect(sent).toEqual([]);
	expect(await issue(alpha)).toMatchObject({ code: 0 });
	for (let i = 0; i < 100 && !sent.length; i++) await Bun.sleep(20);
	expect(performance.now() - watchedAt).toBeLessThan(RECEIVER_FALLBACK_MS);
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain(`slot C grant for request ${alpha.id}`);
	expect(sent[0]).toContain('before START');
	await stop();
	stop = undefined;
	expect(
		await deliverSlotGrant(
			'alpha',
			nonce,
			() => Promise.reject(new Error('duplicate')),
			permitted,
		),
	).toBe(false);
	expect(await optionalText(join(fixture.records, 'runtime/alpha/room.cursor'))).toBeUndefined();
	await headDown('alpha');
	const stale = await fixture.run(['--slot-grant', 'status'], 'alpha');
	expect(stale.out).toContain('"current":false');
}, 20000);

test('re-entering head-down prevents an earlier pending grant from reaching input', async () => {
	const alpha = await request('alpha');
	expect(await rank([alpha.card.id])).toMatchObject({ code: 0 });
	expect(await issue(alpha)).toMatchObject({ code: 0 });
	await headDown('alpha');
	expect(
		await deliverSlotGrant(
			'alpha',
			nonce,
			() => Promise.reject(new Error('stale input')),
			permitted,
		),
	).toBe(false);
	expect((await currentSlotRequest('alpha'))?.grant?.state).toBe('pending');
}, 15000);

test('ranked commands treat corrupt head-down as stale without publishing recovery under their locks', async () => {
	const alpha = await request('alpha');
	const beta = await request('beta');
	expect(await rank([alpha.card.id, beta.card.id])).toMatchObject({ code: 0 });
	expect(await issue(alpha)).toMatchObject({ code: 0 });
	const before = await localHead();
	for (const seat of ['alpha', 'beta'])
		await atomicWrite(join(fixture.records, 'runtime', seat, 'head-down.json'), '{invalid');
	const status = await fixture.run(['--slot-grant', 'status'], 'alpha');
	expect(status.out).toContain('"current":false');
	const queue = await fixture.run(['--slot-grant', 'queue'], 'steward');
	expect(queue.out).toContain('Launch or head-down changed.');
	expect(await issue(beta, '--override', 'Fixture override')).toMatchObject({ code: 1 });
	expect(await localHead()).toBe(before);
}, 15000);

test('ranked status can finish while the same seat has a Room post waiting on publication', async () => {
	const alpha = await request('alpha');
	expect(await rank([alpha.card.id])).toMatchObject({ code: 0 });
	expect(await issue(alpha)).toMatchObject({ code: 0 });
	await atomicWrite(join(fixture.records, 'runtime/alpha/head-down.json'), '{invalid');
	const before = await localHead();
	let post: ReturnType<typeof fixture.run> | undefined;
	let status: ReturnType<typeof fixture.run> | undefined;
	let postResult: Awaited<ReturnType<typeof fixture.run>> | undefined;
	try {
		await locked(`${localRoomPath()}.lock`, async () => {
			post = fixture.run(['--room', 'send', 'Concurrent fixture post'], 'alpha');
			const room = join(fixture.records, 'room');
			for (let i = 0; i < 100; i++) {
				const candidates = (await readdir(room)).filter(
					(name) => name.startsWith('events.json.lock.') && name.endsWith('.pending'),
				);
				if (candidates.length > 1) break;
				if (i === 99) throw new Error('The Room post did not reach the held lock.');
				await Bun.sleep(10);
			}
			status = fixture.run(['--slot-grant', 'status'], 'alpha');
			const result = await Promise.race([status, Bun.sleep(2000).then(() => undefined)]);
			expect(result?.code).toBe(0);
			expect(result?.out).toContain('"current":false');
		});
	} finally {
		[postResult] = await Promise.all([post, status]);
	}
	expect(postResult?.code).toBe(0);
	expect(await localHead()).toBe(before + 1);
}, 15000);
