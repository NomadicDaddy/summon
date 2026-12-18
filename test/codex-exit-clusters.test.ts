import { afterEach, beforeEach, expect, test } from 'bun:test';

import { setCommunicationPause } from '../src/communication-state.ts';
import { codexExitClusters, reportCodexExitCluster } from '../src/desktop/codex-exit-clusters.ts';
import { runtimeFaultDelivery } from '../src/desktop/runtime-fault-delivery.ts';
import { pendingMessages } from '../src/mailbox.ts';
import { readRuntimeFaults } from '../src/runtime-faults.ts';
import { newRecord, saveAgent } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const previousRoot = process.env.SUMMON_HOME;
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});

afterEach(async () => {
	if (previousRoot === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousRoot;
	await fixture.dispose();
});

test('only distinct review-held seats in the same Window and time window cluster', async () => {
	const reports: string[][] = [];
	const report = ({ seats }: { seats: string[] }) => {
		reports.push(seats);
		return Promise.resolve();
	};
	const unexpectedFailure = () => {
		throw new Error('An ordinary cluster report should not fail.');
	};
	const first = codexExitClusters(report, unexpectedFailure);
	const otherWindow = codexExitClusters(report, unexpectedFailure);
	const at = Date.now();
	const held = Promise.resolve(true);
	first.observe('unique', at, held);
	first.observe('unique', at + 10, held);
	first.observe('eligible-for-recovery', at + 12, Promise.resolve(false));
	otherWindow.observe('external', at + 15, held);
	first.observe('alpha', at + 2001, held);
	first.observe('beta', at + 3975, held);
	first.observe('gamma', at + 3980, held);
	first.observe('delta', at + 5000, held);
	first.observe('epsilon', at + 5001, held);
	await Promise.all([first.flush(), otherWindow.flush()]);
	expect(reports).toEqual([
		['alpha', 'beta', 'gamma'],
		['delta', 'epsilon'],
	]);
	await first.flush();
	expect(reports).toHaveLength(2);
});

test('a failed cluster report does not suppress the next independent incident', async () => {
	const reports: string[][] = [];
	let failures = 0;
	const tracker = codexExitClusters(
		({ seats }) => {
			reports.push(seats);
			return reports.length === 1
				? Promise.reject(new Error('fixture fault'))
				: Promise.resolve();
		},
		() => {
			failures += 1;
		},
	);
	const at = Date.now();
	const held = Promise.resolve(true);
	tracker.observe('alpha', at, held);
	tracker.observe('beta', at + 1, held);
	tracker.observe('delta', at + 2001, held);
	tracker.observe('gamma', at + 2002, held);
	await tracker.flush();
	expect(failures).toBe(1);
	expect(reports).toEqual([
		['alpha', 'beta'],
		['delta', 'gamma'],
	]);
});

test('the Window retains and shows a clustered exit even when mail is halted', async () => {
	await saveAgent('steward', {
		...newRecord('steward', fixture.root, 'claude'),
		memberType: 'pm',
	});
	await setCommunicationPause(true);
	const at = Date.now();
	const visible: string[] = [];
	const delivery = runtimeFaultDelivery(
		() => new Date(at).toISOString(),
		(event) => {
			if (event.type === 'error') visible.push(event.message);
		},
	);
	await reportCodexExitCluster(
		{ seats: ['alpha', 'beta'], firstAt: at, lastAt: at + 10 },
		(message) => delivery.send({ type: 'error', source: 'codex.exit.cluster', message }),
	);
	await delivery.flush();
	const faults = (await readRuntimeFaults({ limit: 10 })).entries;
	expect(visible).toHaveLength(1);
	expect(faults).toHaveLength(1);
	expect(faults[0]).toMatchObject({ source: 'codex.exit.cluster', text: visible[0] });
	expect(await pendingMessages('steward')).toHaveLength(0);
});
