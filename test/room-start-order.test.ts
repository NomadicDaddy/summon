import { afterEach, beforeEach, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamEvent } from '../src/desktop/types.ts';

import { Team, type TerminalProcess } from '../src/desktop/team.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { newRecord } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// The PM starts first after an @all, and no start waits for another (Phillip #119146).

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	for (const name of ['carl', 'dave', 'edgar', 'hugo', 'zoe'])
		await writeFile(
			join(fixture.records, `${name}.json`),
			JSON.stringify({
				...newRecord(name, fixture.root, 'claude'),
				...(name === 'zoe' ? { memberType: 'pm' } : {}),
			}),
		);
});
afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

function harness(fail?: string) {
	const launches: string[] = [];
	const snapshots: TeamEvent[] = [];
	const pty: TerminalProcess = {
		pid: 1,
		onData: () => ({ dispose: () => {} }),
		onExit: () => ({ dispose: () => {} }),
		write: () => {},
		resize: () => {},
		kill: () => {},
	};
	const team = new Team(
		'bun',
		'cli.ts',
		(event) => {
			if (event.type === 'snapshot') snapshots.push(event);
		},
		(_file, args) => {
			const slug = args[args.indexOf('__session') + 1] ?? '';
			if (slug === fail) throw new Error('Fixture launch failed');
			launches.push(slug);
			return pty;
		},
	);
	return { team, launches, snapshots };
}

const post = (text: string, offline?: string[]) =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text,
		replyTo: null,
		source: 'local',
		...(offline ? { groups: { offline } } : {}),
	});

test('@all and @offline start the PM first, whatever its name', async () => {
	const all = harness();
	await all.team.wakeMentions(await post('@all restarting'));
	expect(all.launches[0]).toBe('zoe');
	expect(all.launches.toSorted()).toEqual([
		'alpha',
		'beta',
		'carl',
		'dave',
		'edgar',
		'hugo',
		'zoe',
	]);

	const offline = harness();
	await offline.team.wakeMentions(await post('@offline come back', ['carl', 'dave', 'zoe']));
	expect(offline.launches[0]).toBe('zoe');
	expect(offline.launches).toHaveLength(3);
});

test('a PM that cannot start leaves the others starting', async () => {
	const h = harness('zoe');
	await h.team.wakeMentions(await post('@all restarting'));
	expect(h.launches).toHaveLength(6);
});

test('no start waits for the overview of the team, and the last one is still shown', async () => {
	const h = harness();
	const gate = Promise.withResolvers<undefined>();
	const snapshot = h.team.snapshot.bind(h.team);
	let taken = 0;
	h.team.snapshot = async () => {
		taken++;
		await gate.promise;
		return snapshot();
	};
	await h.team.wakeMentions(await post('@all restarting'));
	expect(h.launches).toHaveLength(7);
	expect(taken).toBe(1);
	expect(h.snapshots).toEqual([]);
	gate.resolve(undefined);
	// The first overview was begun before the later starts, so the window drops it.
	const deadline = performance.now() + 4000;
	while (!h.snapshots.length && performance.now() < deadline) await Bun.sleep(5);
	expect(taken).toBe(2);
	expect(h.snapshots).toHaveLength(1);
	const last = h.snapshots.at(-1);
	if (last?.type !== 'snapshot') throw new Error('No overview was shown.');
	expect(last.value.agents.filter(({ status }) => status === 'running')).toHaveLength(7);
});

test('a PM whose start is stuck holds the others up only briefly', async () => {
	const h = harness();
	const stuck = Promise.withResolvers<undefined>();
	const start = h.team.start.bind(h.team);
	h.team.start = async (...args) => {
		if (args[0] === 'zoe') await stuck.promise;
		await start(...args);
	};
	const woken = h.team.wakeMentions(await post('@all restarting'));
	const deadline = performance.now() + 4000;
	while (h.launches.length < 6 && performance.now() < deadline) await Bun.sleep(20);
	expect(h.launches).toHaveLength(6);
	stuck.resolve(undefined);
	await woken;
	expect(h.launches.at(-1)).toBe('zoe');
});
