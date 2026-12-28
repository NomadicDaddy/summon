import { afterEach, beforeEach, expect, test } from 'bun:test';

import { initializeActivity } from '../src/agent-activity.ts';
import { slotTurns } from '../src/slot-next.ts';
import { newRecord, saveAgent } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const previousHome = process.env.SUMMON_HOME;
const pin = 'a'.repeat(40);
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	await saveAgent('steward', {
		...newRecord('steward', fixture.root, 'claude'),
		memberType: 'pm',
	});
	await initializeActivity('steward', 'test-launch');
});

afterEach(async () => {
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	await fixture.dispose();
});

const order = (slot: string, ...names: string[]) =>
	fixture.run(['--slot', 'next', slot, ...names], 'steward');
const turns = async (): Promise<string[]> =>
	(await slotTurns()).map(({ slot, slug }) => `${slot} ${slug}`);
async function hold(slot: string, seat: string, run: string): Promise<string> {
	const held = await fixture.run(['--slot', 'acquire', slot, run, pin], seat);
	expect(held.code).toBe(0);
	return (JSON.parse(held.out) as { id: string }).id;
}
const release = (slot: string, seat: string, id: string) =>
	fixture.run(['--slot', 'release', slot, id, 'Every process has exited'], seat);

test('a turn is used up by a run taken after the order, once for each time it is named', async () => {
	expect(await turns()).toEqual([]);
	const before = await hold('A', 'beta', 'before-the-order');
	expect((await order('A', 'Alpha', 'beta', 'alpha')).code).toBe(0);
	expect(await turns()).toEqual(['A alpha']);
	expect((await release('A', 'beta', before)).code).toBe(0);
	expect(await turns()).toEqual(['A alpha']);
	const alpha = await hold('A', 'alpha', 'first-turn');
	expect(await turns()).toEqual(['A beta']);
	await release('A', 'alpha', alpha);
	await release('A', 'beta', await hold('A', 'beta', 'second-turn'));
	expect(await turns()).toEqual(['A alpha']);
	await hold('A', 'alpha', 'third-turn');
	expect(await turns()).toEqual([]);
}, 30_000);

test('an order may begin with the teammate who holds the slot, during that run and after it', async () => {
	const held = await hold('A', 'beta', 'before-the-order');
	await order('A', 'beta', 'alpha');
	expect(await turns()).toEqual(['A alpha']);
	await release('A', 'beta', held);
	expect(await turns()).toEqual(['A alpha']);
	await order('A', 'beta', 'alpha');
	expect(await turns()).toEqual(['A beta']);
}, 30_000);

test('each slot has its own order, a new one replaces it, and no names clear it', async () => {
	await order('A', 'alpha');
	await order('B', 'beta');
	await order('A', 'beta');
	expect(await turns()).toEqual(['A beta', 'B beta']);
	await order('A');
	expect(await turns()).toEqual(['B beta']);
}, 30_000);

test('only Steward orders, only for a slot and teammates there are', async () => {
	expect((await fixture.run(['--slot', 'next', 'A', 'beta'], 'alpha')).code).toBe(1);
	expect((await order('D', 'alpha')).code).toBe(1);
	expect((await order('A', 'alpha', 'nobody')).code).toBe(1);
	expect(await turns()).toEqual([]);
}, 30_000);
