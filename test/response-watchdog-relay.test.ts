import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

import type { WakeTarget } from '../src/wake-part.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import {
	claudeInputSubmitted,
	initializeClaudeTurn,
	observeClaudeTurn,
} from '../src/claude-turn-state.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { readOwnChunk } from '../src/mail-read.ts';
import { sendMessage } from '../src/mailbox.ts';
import { openCheckpointWith } from '../src/open-checkpoint.ts';
import { relayResponseWatchdog } from '../src/response-watchdog-relay.ts';
import {
	dismissResponseEpisode,
	responseStatus,
	updateResponseState,
} from '../src/response-watchdog-store.ts';
import { evaluateResponseWatchdog } from '../src/response-watchdog.ts';
import { newRecord } from '../src/store.ts';
import { createWakeCoordinator } from '../src/wake-coordinator.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

interface Batch {
	receipt: string;
	package: { phase: string };
}

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = {
	home: process.env.SUMMON_HOME,
	agent: process.env.SUMMON_AGENT,
	nonce: process.env.SUMMON_NONCE,
};
let now = 1000000;
let wall: ReturnType<typeof spyOn<typeof Date, 'now'>>;
let monotonic: ReturnType<typeof spyOn<typeof performance, 'now'>>;
const nonce = 'relay-fixture';
const evaluate = () => evaluateResponseWatchdog('alpha', nonce);
const inbox = () => join(fixture.records, 'mailboxes/steward/inbox');
const relayPath = () => join(fixture.records, 'runtime/alpha/response-watchdog-relay.json');
const messages = async () =>
	Promise.all(
		(await readdir(inbox()).catch(() => []))
			.filter((p) => p.endsWith('.md'))
			.map((p) => readFile(join(inbox(), p), 'utf8')),
	);
const observePaneTurn = (sequence: number, kind: string, turn: string | null) =>
	observeClaudeTurn('alpha', nonce, 'fixture-observer', {
		session: 'fixture-thread',
		epoch: 1,
		sequence,
		kind,
		turn,
		draft: false,
		completed: kind === 'complete',
	});
async function startPaneTurn() {
	await initializeClaudeTurn('alpha', nonce, 'fixture-thread', 'fixture-observer');
	await observePaneTurn(1, 'attach', null);
	await observePaneTurn(2, 'start', 'predecessor');
}

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = nonce;
	await initializeActivity('alpha', nonce);
	now = 1000000;
	wall = spyOn(Date, 'now').mockImplementation(() => now);
	monotonic = spyOn(performance, 'now').mockImplementation(() => now);
	await atomicWrite(
		join(fixture.records, 'steward.json'),
		JSON.stringify({ ...newRecord('steward', fixture.root, 'codex'), memberType: 'pm' }),
	);
	await atomicWrite(join(fixture.records, `runtime/alpha/${nonce}.ready`), nonce);
});

afterEach(async () => {
	wall.mockRestore();
	monotonic.mockRestore();
	if (previous.home === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous.home;
	if (previous.agent === undefined) delete process.env.SUMMON_AGENT;
	else process.env.SUMMON_AGENT = previous.agent;
	if (previous.nonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = previous.nonce;
	await fixture.dispose();
});

test.each(['suspected', 'predecessor-finished', 'no-write', 'running'] as const)(
	'waiting Claude work reports pane input evidence for %s',
	async (condition) => {
		await startPaneTurn();
		if (condition !== 'running')
			await claudeInputSubmitted('alpha', nonce, () =>
				condition === 'no-write' ? undefined : false,
			);
		if (condition === 'predecessor-finished')
			await observePaneTurn(3, 'complete', 'predecessor');
		await sendMessage('alpha', 'alpha', 'PRIVATE waiting work');
		await evaluate();
		expect(await messages()).toHaveLength(0);
		now += 600000;
		await evaluate();
		const alerts = await messages();
		expect(alerts).toHaveLength(1);
		if (condition === 'suspected')
			expect(alerts[0]).toContain('Suspected Claude pane input wedge');
		else if (condition === 'predecessor-finished')
			expect(alerts[0]).toContain(
				'The previous Claude turn completed while notice delivery stayed held',
			);
		else {
			expect(alerts[0]).toContain(
				condition === 'running'
					? 'Claude records an outstanding turn'
					: 'The cause is unverified',
			);
			expect(alerts[0]).not.toContain('pane Enter');
		}
		if (condition === 'suspected' || condition === 'predecessor-finished')
			expect(alerts[0]).toContain('pane Enter during a running turn, 10 min ago');
		expect(alerts[0]).not.toContain('PRIVATE waiting work');
		await evaluate();
		expect(await messages()).toHaveLength(1);
	},
);

test.each(['before', 'after'] as const)(
	'pane Enter %s a quiet watchdog poll is diagnosed for the first waiting cohort',
	async (when) => {
		await startPaneTurn();
		if (when === 'after') await evaluate();
		await claudeInputSubmitted('alpha', nonce, () => false);
		if (when === 'before') await evaluate();
		await evaluate();
		expect(await messages()).toHaveLength(0);

		await sendMessage('alpha', 'alpha', 'first waiting cohort');
		await evaluate();
		now += 600000;
		await evaluate();
		const alerts = await messages();
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toContain('Suspected Claude pane input wedge');
	},
);

test('a retired watchdog cohort cannot lend its pane Enter to another cohort', async () => {
	await startPaneTurn();
	const old = await sendMessage('alpha', 'alpha', 'first cohort');
	await evaluate();
	await claudeInputSubmitted('alpha', nonce, () => false);
	now += 600000;
	await evaluate();
	expect((await messages())[0]).toContain('Suspected Claude pane input wedge');
	const episode = (await responseStatus('alpha', nonce))?.id;
	await readOwnChunk('alpha', old, 0, 32768);
	await evaluate();
	await sendMessage('alpha', 'alpha', 'new cohort, same launch');
	await evaluate();
	now += 600000;
	await evaluate();
	const current = (await responseStatus('alpha', nonce))?.id;
	expect(current).toBeDefined();
	expect(current).not.toBe(episode);
	const latest = (await messages()).find((text) => text.includes(`Episode ${current}.`));
	expect(latest).toContain('The cause is unverified');
	expect(latest).not.toContain('pane Enter');
});

test.each(['submit', 'start', 'enter', 'complete'] as const)(
	'a pending alert rechecks pane evidence after a paused %s',
	async (kind) => {
		await startPaneTurn();
		await sendMessage('alpha', 'alpha', 'pending work');
		await evaluate();
		if (kind !== 'enter') await claudeInputSubmitted('alpha', nonce, () => false);
		const comms = join(fixture.records, 'communications/state.json');
		const pause = (paused: boolean) =>
			atomicWrite(
				comms,
				JSON.stringify({ paused, changedAt: now, source: 'test', updates: {} }),
			);
		await pause(true);
		now += 600000;
		await updateResponseState('alpha', nonce, (previous) =>
			Promise.resolve({
				observations: previous?.episode.expectations ?? [],
				targets: previous?.targets ?? {},
				suspended: false,
			}),
		);
		await relayResponseWatchdog('alpha', nonce);
		expect(await messages()).toHaveLength(0);
		if (kind === 'enter') await claudeInputSubmitted('alpha', nonce, () => false);
		else await observePaneTurn(3, kind, kind === 'start' ? 'replacement' : 'predecessor');
		await pause(false);
		await relayResponseWatchdog('alpha', nonce);
		await relayResponseWatchdog('alpha', nonce);
		const alerts = await messages();
		expect(alerts).toHaveLength(1);
		if (kind === 'enter') expect(alerts[0]).toContain('Suspected Claude pane input wedge');
		else if (kind === 'complete')
			expect(alerts[0]).toContain(
				'The previous Claude turn completed while notice delivery stayed held',
			);
		else {
			expect(alerts[0]).toContain('Claude records an outstanding turn');
			expect(alerts[0]).not.toContain('pane Enter');
		}
	},
);

test('pane recovery preserves a published alert when its journal acknowledgement was interrupted', async () => {
	await startPaneTurn();
	const id = await sendMessage('alpha', 'alpha', 'pending work');
	await evaluate();
	await claudeInputSubmitted('alpha', nonce, () => false);
	now += 600000;
	await evaluate();
	const alerts = await messages();
	expect(alerts[0]).toContain('Suspected Claude pane input wedge');
	const journal = JSON.parse(await readFile(relayPath(), 'utf8')) as {
		recipients: { sent: boolean }[];
	};
	for (const recipient of journal.recipients) recipient.sent = false;
	await atomicWrite(relayPath(), JSON.stringify(journal));
	await observePaneTurn(3, 'start', 'replacement');
	await relayResponseWatchdog('alpha', nonce);
	expect(await messages()).toEqual(alerts);
	await readOwnChunk('alpha', id, 0, 32768);
	await evaluate();
	expect((await messages()).filter((text) => text.includes('episode has resolved'))).toHaveLength(
		1,
	);
});

for (const provider of ['claude', 'codex', 'grok', 'kilo'] as const) {
	test(`${provider} progress hides attention without duplicating or resolving its PM alert`, async () => {
		await atomicWrite(
			join(fixture.records, 'alpha.json'),
			JSON.stringify(newRecord('alpha', fixture.root, provider)),
		);
		const update = async (progress: number, clear = false) => {
			await updateResponseState('alpha', nonce, () =>
				Promise.resolve({
					observations: clear
						? []
						: [{ id: 'inventory', condition: 'inventory', progress }],
					targets: {},
					suspended: false,
				}),
			);
			await relayResponseWatchdog('alpha', nonce);
		};
		await update(0);
		now += 600000;
		await update(0);
		const episode = (await responseStatus('alpha', nonce))?.id;
		expect((await responseStatus('alpha', nonce))?.phase).toBe('attention');
		expect(await messages()).toHaveLength(1);
		now += 60000;
		await update(1);
		expect((await responseStatus('alpha', nonce))?.phase).toBe('observing');
		expect((await responseStatus('alpha', nonce))?.id).toBe(episode);
		expect(await messages()).toHaveLength(1);
		now += 600000;
		await update(1);
		expect((await responseStatus('alpha', nonce))?.phase).toBe('attention');
		expect(await messages()).toHaveLength(1);
		await update(1, true);
		expect(await messages()).toHaveLength(2);
		expect((await messages()).some((text) => text.includes('episode has resolved'))).toBe(true);
	});

	test(`${provider} watchdog relays one alert and exact-read resolution without retrying provider input`, async () => {
		await atomicWrite(
			join(fixture.records, 'alpha.json'),
			JSON.stringify(newRecord('alpha', fixture.root, provider)),
		);
		const id = await sendMessage('alpha', 'alpha', 'PRIVATE monitored body');
		let inputs = 0;
		const cycle = createWakeCoordinator(
			'alpha',
			nonce,
			() => {
				inputs++;
				return Promise.resolve();
			},
			() => true,
			() => Promise.resolve(true),
			{},
		);
		await cycle();
		expect(inputs).toBe(1);
		now += 600000;
		await cycle();
		await Promise.all([
			relayResponseWatchdog('alpha', nonce),
			relayResponseWatchdog('alpha', nonce),
		]);
		const alert = await messages();
		expect(alert).toHaveLength(1);
		expect(alert[0]).toContain('Notice handed to the provider, not confirmed as read 10 min');
		expect(alert[0]).not.toContain('PRIVATE monitored body');
		now += 3600000;
		await cycle();
		expect(inputs).toBe(1);
		expect(await messages()).toHaveLength(1);
		await readOwnChunk('alpha', id, 0, 32768);
		await evaluate();
		await evaluate();
		expect(await messages()).toHaveLength(2);
		expect((await messages()).some((text) => text.includes('episode has resolved'))).toBe(true);
	});
}

test.each([
	['mail', 'claude'],
	['room', 'codex'],
	['mail', 'grok'],
	['room', 'kilo'],
] as const)(
	'an alert names the open batch when only the receipt for a %s item is missing, for %s',
	async (source, provider) => {
		await atomicWrite(
			join(fixture.records, 'alpha.json'),
			JSON.stringify(newRecord('alpha', fixture.root, provider)),
		);
		const cycle = createWakeCoordinator(
			'alpha',
			nonce,
			() => Promise.resolve(),
			() => true,
			() => Promise.resolve(true),
			{},
		);
		const send = (text: string) =>
			source === 'mail'
				? sendMessage('alpha', 'alpha', text)
				: fixture.run(['--room', 'send', `@alpha ${text}`], 'beta');
		await send('PRIVATE read but not confirmed');
		await cycle();
		const opened = await fixture.run(['--checkpoint'], 'alpha', { SUMMON_NONCE: nonce });
		expect(opened.code).toBe(0);
		const state = await fixture.read('runtime/alpha/checkpoint.json');
		now += 600000;
		await cycle();
		const [alert] = await messages();
		expect(alert).toContain('Notice handed to the provider, not confirmed as read 10 min');
		expect(alert).toContain('alpha fetched this work with summon --checkpoint at');
		expect(alert).toContain('on page 1 of 1. Still missing is the receipt of page 1, so');
		expect(alert).not.toContain('The cause is unverified');
		expect(alert).not.toContain('PRIVATE');
		expect(await fixture.read('runtime/alpha/checkpoint.json')).toBe(state);
	},
);

test('an alert tells the page with the work from the receipt that is missing', async () => {
	const cycle = createWakeCoordinator(
		'alpha',
		nonce,
		() => Promise.resolve(),
		() => true,
		() => Promise.resolve(true),
		{},
	);
	// Six long posts make more than one page, and the last of them is for alpha.
	for (let index = 0; index < 6; index++)
		await fixture.run(
			['--room', 'send', `${index === 5 ? '@alpha ' : ''}${index} ${'x'.repeat(3900)}`],
			'beta',
		);
	await cycle();
	const opened = await fixture.run(['--checkpoint'], 'alpha', { SUMMON_NONCE: nonce });
	let batch = JSON.parse(opened.out) as Batch;
	const target: WakeTarget = { source: 'room', key: 'local', through: 6, ids: [] };
	expect(await openCheckpointWith('alpha', target)).toContain(
		'on page 2 of 2. Still missing is the receipt of page 1,',
	);
	// The batch reaches past post 7, but doesn't hold it.
	expect(await openCheckpointWith('alpha', { ...target, through: 7 })).toBeUndefined();
	while (batch.package.phase === 'page')
		batch = JSON.parse(
			(
				await fixture.run(['--checkpoint', batch.receipt], 'alpha', {
					SUMMON_NONCE: nonce,
				})
			).out,
		) as Batch;
	// The confirmed page is progress, and the ten minutes begin anew with it.
	await cycle();
	now += 600000;
	await cycle();
	expect((await messages())[0]).toContain(
		'on page 2 of 2. Still missing is the final receipt, after all pages, so',
	);
});

test('an open batch without the waiting work is no explanation', async () => {
	const cycle = createWakeCoordinator(
		'alpha',
		nonce,
		() => Promise.resolve(),
		() => true,
		() => Promise.resolve(true),
		{},
	);
	await fixture.run(['--room', 'send', 'not for alpha'], 'beta');
	await fixture.run(['--checkpoint'], 'alpha', { SUMMON_NONCE: nonce });
	await sendMessage('alpha', 'alpha', 'came later');
	await cycle();
	now += 600000;
	await cycle();
	const [alert] = await messages();
	expect(alert).toContain('The cause is unverified');
	expect(alert).not.toContain('fetched this work');
});

test('archived publication survives a crash before journal acknowledgement and still resolves once', async () => {
	const id = await sendMessage('alpha', 'alpha', 'read later');
	await evaluate();
	now += 600000;
	await evaluate();
	const before = JSON.parse(await readFile(relayPath(), 'utf8')) as {
		recipients: { sent: boolean; alertId: string }[];
	};
	const recipient = before.recipients[0];
	if (!recipient) throw new Error('Missing recipient');
	const archive = join(fixture.records, 'mailboxes/steward/archive', `${recipient.alertId}.md`);
	await atomicWrite(archive, await readFile(join(inbox(), `${recipient.alertId}.md`), 'utf8'));
	await rename(join(inbox(), `${recipient.alertId}.md`), archive);
	for (const recipient of before.recipients) recipient.sent = false;
	await atomicWrite(relayPath(), JSON.stringify(before));
	await readOwnChunk('alpha', id, 0, 32768);
	await evaluate();
	await evaluate();
	expect(await messages()).toHaveLength(1);
	expect((await messages())[0]).toContain('episode has resolved');
});

test('halt queues resolution; dismissal does not resolve; replacement is not claimed as read', async () => {
	await sendMessage('alpha', 'alpha', 'read later');
	await evaluate();
	now += 600000;
	await evaluate();
	const state = await responseStatus('alpha', nonce);
	if (!state) throw new Error('Missing episode');
	await dismissResponseEpisode('alpha', nonce, state.id);
	await evaluate();
	expect(await messages()).toHaveLength(1);
	const pause = join(fixture.records, 'communications/state.json');
	await atomicWrite(
		pause,
		JSON.stringify({ paused: true, changedAt: now, source: 'test', updates: {} }),
	);
	await evaluateResponseWatchdog('alpha', 'replacement');
	expect(await messages()).toHaveLength(1);
	await atomicWrite(
		pause,
		JSON.stringify({ paused: false, changedAt: now, source: 'test', updates: {} }),
	);
	await evaluateResponseWatchdog('alpha', 'replacement');
	expect(await messages()).toHaveLength(2);
	expect((await messages()).some((text) => text.includes('not read confirmation'))).toBe(true);
});

test('Steward never self-escalates and a different named owner cannot relay', async () => {
	expect(
		await relayResponseWatchdog('beta', nonce).catch((error: unknown) => error),
	).toBeInstanceOf(Error);
	process.env.SUMMON_AGENT = 'steward';
	await initializeActivity('steward', nonce);
	await sendMessage('steward', 'steward', 'PM work');
	await evaluateResponseWatchdog('steward', nonce);
	now += 600000;
	await evaluateResponseWatchdog('steward', nonce);
	expect((await responseStatus('steward', nonce))?.phase).toBe('attention');
	expect(await messages()).toHaveLength(1);
});

test('replay refuses an existing ID with different content and never duplicates an archived message', async () => {
	const id = crypto.randomUUID();
	await sendMessage('alpha', 'steward', 'original', { id, replaySafe: true });
	expect(
		await sendMessage('alpha', 'steward', 'changed', { id, replaySafe: true }).catch(
			(error: unknown) => error,
		),
	).toBeInstanceOf(Error);
	await sendMessage('alpha', 'steward', 'original', { id, replaySafe: true });
	expect(await messages()).toHaveLength(1);
});

test('a new evaluator process retains the alert journal and does not resend after PM archival', async () => {
	await initializeActivity('alpha', 'reload-fixture');
	const run = async (time: number) => {
		const child = Bun.spawn({
			cmd: [
				process.execPath,
				join(import.meta.dir, 'fixtures/response-watchdog-reload.ts'),
				String(time),
			],
			env: { ...process.env, SUMMON_NONCE: 'reload-fixture' },
			stdout: 'pipe',
			stderr: 'pipe',
			windowsHide: true,
		});
		const [code, error] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
			new Response(child.stdout).text(),
		]);
		expect(code).toBe(0);
		expect(error).toBe('');
	};
	await run(1000000);
	await run(1600000);
	expect(await messages()).toHaveLength(1);
	const [file] = (await readdir(inbox())).filter((p) => p.endsWith('.md'));
	if (!file) throw new Error('Missing alert');
	const archived = join(fixture.records, 'mailboxes/steward/archive', file);
	await atomicWrite(archived, await readFile(join(inbox(), file), 'utf8'));
	await rename(join(inbox(), file), archived);
	await run(2000000);
	expect(await messages()).toHaveLength(0);
});

test('invalid relay state fails closed without inventing a new alert', async () => {
	await atomicWrite(relayPath(), '{broken');
	expect(await evaluate().catch((error: unknown) => error)).toBeInstanceOf(Error);
	expect(await messages()).toHaveLength(0);
});
