import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { RestScanDiagnostic } from '../src/desktop/rest.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import { tickRest } from '../src/desktop/rest.ts';
import { Team } from '../src/desktop/team.ts';
import { appendLocalEvent, localRoomPath } from '../src/local-room.ts';
import { locked, optionalText } from '../src/mail-files.ts';
import { readRest, refreshRest, restCommand, restSuppressed } from '../src/rest.ts';
import { loadAgent, newRecord, saveAgent } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = {
	home: process.env.SUMMON_HOME,
	agent: process.env.SUMMON_AGENT,
	nonce: process.env.SUMMON_NONCE,
};
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await initializeActivity('alpha', 'test-launch');
});
afterEach(async () => {
	if (previous.home === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous.home;
	if (previous.agent === undefined) delete process.env.SUMMON_AGENT;
	else process.env.SUMMON_AGENT = previous.agent;
	if (previous.nonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = previous.nonce;
	await fixture.dispose();
});

test('roster observes a committed confirmation during contention; wakes wait without uncertainty', async () => {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const saved = await readRest('alpha');
	const events: unknown[] = [];
	const team = new Team(
		'bun',
		'cli.ts',
		(event) => events.push(event),
		() => {
			throw new Error('No contention test may start a provider');
		},
	);
	let diagnostic: RestScanDiagnostic | undefined;
	await locked(join(fixture.records, 'runtime/alpha/rest.json.lock'), async () => {
		const [snapshot, tick, suppression] = await Promise.allSettled([
			team.snapshot(),
			tickRest(team, (value) => {
				diagnostic = value;
			}),
			restSuppressed('alpha'),
		]);
		expect(snapshot.status).toBe('fulfilled');
		if (snapshot.status !== 'fulfilled') throw snapshot.reason;
		expect(
			snapshot.value.agents.find((agent) => agent.slug === 'alpha')?.restConfirmation,
		).toBe(saved?.id);
		expect(tick.status).toBe('fulfilled');
		expect(suppression).toEqual({ status: 'fulfilled', value: true });
		expect(events).toHaveLength(0);
		expect(await readRest('alpha')).toEqual(saved);
	});
	expect(diagnostic?.ownerCount).toBe(2);
	const alpha = diagnostic?.slowestOwners.find((owner) => owner.name === 'alpha');
	expect(alpha?.outcome).toBe('lock-busy');
	expect(alpha?.wakeChecks?.hibernationMs).toBeGreaterThanOrEqual(0);
	expect(alpha?.wakeChecks?.lockWaitMs).toBeGreaterThan(0);
	expect(alpha?.wakeChecks?.refreshMs).toBeUndefined();
	expect(alpha?.wakeChecks?.evidence).toEqual({});
	expect((await refreshRest('alpha'))?.id).toBe(saved?.id);
}, 15000);

test('rest diagnostics retain only the slowest eight owners and account for the remainder', async () => {
	for (const name of ['gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota']) {
		await writeFile(
			join(fixture.records, `${name}.json`),
			JSON.stringify(newRecord(name, fixture.root, 'claude')),
		);
	}
	const team = new Team(
		'bun',
		'cli.ts',
		() => {},
		() => {
			throw new Error('No diagnostic test may start a provider');
		},
	);
	let diagnostic: RestScanDiagnostic | undefined;
	await tickRest(team, (value) => {
		diagnostic = value;
	});
	if (!diagnostic) throw new Error('Missing rest diagnostic');
	expect(diagnostic.ownerCount).toBe(9);
	expect(diagnostic.slowestOwners).toHaveLength(8);
	expect(new Set(diagnostic.slowestOwners.map((owner) => owner.name)).size).toBe(8);
	expect(Number.isFinite(diagnostic.otherOwnersMs)).toBe(true);
	expect(diagnostic.otherOwnersMs).toBeGreaterThanOrEqual(0);
}, 15000);

test('rest diagnostics separate snapshot, evidence and recheck for ready owners', async () => {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const saved = await readRest('alpha');
	const team = new Team(
		'bun',
		'cli.ts',
		() => {},
		() => {
			throw new Error('No diagnostic test may start a provider');
		},
	);
	let diagnostic: RestScanDiagnostic | undefined;
	await tickRest(team, (value) => {
		diagnostic = value;
	});
	const alpha = diagnostic?.slowestOwners.find((owner) => owner.name === 'alpha');
	const beta = diagnostic?.slowestOwners.find((owner) => owner.name === 'beta');
	expect(alpha?.wakeChecks?.snapshotMs).toBeGreaterThanOrEqual(0);
	expect(alpha?.wakeChecks?.evidenceMs).toBeGreaterThanOrEqual(0);
	expect(alpha?.wakeChecks?.evidence.roomMs).toBeGreaterThanOrEqual(0);
	expect(alpha?.wakeChecks?.recheckMs).toBeGreaterThanOrEqual(0);
	expect(alpha?.wakeChecks?.lockWaitMs).toBeGreaterThanOrEqual(0);
	expect(beta?.wakeChecks?.snapshotMs).toBeGreaterThanOrEqual(0);
	expect(beta?.wakeChecks?.evidenceMs).toBeUndefined();
	expect(beta?.wakeChecks?.recheckMs).toBeUndefined();
	expect(beta?.wakeChecks?.lockWaitMs).toBeUndefined();
	expect(await readRest('alpha')).toEqual(saved);
});

test('readiness with a configured PM and Telegram stays local and releases its lock', async () => {
	const pm = await loadAgent('beta');
	if (!pm) throw new Error('Missing fixture PM');
	pm.memberType = 'pm';
	await saveAgent('beta', pm);
	await mkdir(join(fixture.records, 'integrations'));
	await writeFile(
		join(fixture.records, 'integrations/telegram.json'),
		JSON.stringify({
			botToken: '123:fixture',
			chatId: '1',
		}),
	);
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = 'test-launch';
	const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
		Object.assign(() => Promise.resolve(Response.json({ ok: true, result: [] })), {
			preconnect: globalThis.fetch.preconnect,
		}),
	);
	try {
		await restCommand(['ready']);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(
			await optionalText(join(fixture.records, 'runtime/alpha/rest.json.lock')),
		).toBeUndefined();
		expect((await readRest('alpha'))?.mode).toBe('ready');
	} finally {
		fetchMock.mockRestore();
	}
});

test('an in-flight first confirmation suppresses notices before rest.json exists', async () => {
	expect(await readRest('alpha')).toBeUndefined();
	await locked(join(fixture.records, 'runtime/alpha/rest.json.lock'), async () => {
		expect(await restSuppressed('alpha')).toBe(true);
	});
	expect(await refreshRest('alpha')).toBeUndefined();
	expect(await restSuppressed('alpha')).toBe(false);
}, 15000);

test('absent and cancelled rest states do not acquire poll locks', async () => {
	const links = spyOn(fs, 'link');
	try {
		expect(await refreshRest('alpha')).toBeUndefined();
		expect(links).not.toHaveBeenCalled();
		expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
		expect((await fixture.run(['--rest', 'cancel'], 'alpha')).code).toBe(0);
		links.mockClear();
		expect((await refreshRest('alpha'))?.mode).toBe('awake');
		expect(links).not.toHaveBeenCalled();
	} finally {
		links.mockRestore();
	}
});

test('unchanged rest observations share one large Room read across owners', async () => {
	const history = Array.from({ length: 1200 }, (_, index) => ({
		id: index + 1,
		at: new Date().toISOString(),
		sender: { kind: 'agent', id: index % 2 ? 'alpha' : 'beta' },
		text: 'Fixture ordinary Room history',
		replyTo: null,
		source: 'local',
	}));
	await mkdir(join(fixture.records, 'room'), { recursive: true });
	await writeFile(localRoomPath(), JSON.stringify(history));
	for (const owner of ['alpha', 'beta'])
		expect((await fixture.run(['--rest', 'ready'], owner)).code).toBe(0);
	const team = new Team(
		'bun',
		'cli.ts',
		() => {},
		() => {
			throw new Error('Unexpected spawn');
		},
	);
	let diagnostic: RestScanDiagnostic | undefined;
	await tickRest(team, (value) => {
		diagnostic = value;
	});
	expect(diagnostic?.sharedRoomReads).toBe(1);
	expect(
		diagnostic?.slowestOwners.map((owner) => owner.wakeChecks?.evidence.roomReads ?? 0),
	).toEqual([0, 0]);
	expect((await readRest('alpha'))?.mode).toBe('ready');
	expect((await readRest('beta'))?.mode).toBe('ready');
});

test('a shared Room observation cannot authorize a wake absent from current Room history', async () => {
	expect((await fixture.run(['--rest', 'ready'], 'alpha')).code).toBe(0);
	const input = {
		sender: { kind: 'user' as const, id: 'operator' },
		text: '@alpha Fixture addressed work',
		replyTo: null,
		source: 'local',
	};
	const event = { ...input, id: 1, at: new Date().toISOString() };
	expect((await refreshRest('alpha', undefined, () => Promise.resolve([event])))?.mode).toBe(
		'ready',
	);
	await appendLocalEvent(input);
	expect((await refreshRest('alpha', undefined, () => Promise.resolve([event])))?.mode).toBe(
		'wake-requested',
	);
});
