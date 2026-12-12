import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { StoreSpec } from '../scripts/radio/script.ts';

import { makeCanaryHome } from '../scripts/radio/canary.ts';
import {
	assertFabricatedStore,
	registeredNames,
	setupStore,
	standInSeatFolder,
} from '../scripts/radio/engine-setup.ts';
import { buildStoreFiles, senderFor } from '../scripts/radio/fixtures.ts';
import { parseScript } from '../scripts/radio/script.ts';
import { storeEnv, verifyStore } from '../scripts/radio/store-check.ts';
import { readBoard } from '../src/board.ts';
import { localEvents } from '../src/local-room.ts';
import { listSchedules } from '../src/schedules.ts';
import { listAgentSlugs, loadAgent } from '../src/store.ts';

const spec: StoreSpec = parseScript(
	JSON.parse(
		await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'demo-90s.json'), 'utf8'),
	) as unknown,
).store;
const folders: string[] = [];

async function folder(prefix: string): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), prefix));
	folders.push(path);
	return path;
}

/** A custom teams base, standing in for SUMMON_TEAMS_HOME, with one registered seat in one team. */
async function customBase(seat: string): Promise<string> {
	const base = await folder('summon-radio-base-');
	await mkdir(join(base, 'team-work'));
	await writeFile(join(base, 'team-work', `${seat}.json`), '{}');
	return base;
}

/** Await a promise that must reject, and return its message. */
async function rejection(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error: unknown) {
		return error instanceof Error ? error.message : 'a non-Error rejection';
	}
	throw new Error('Expected a rejection.');
}

afterEach(async () => {
	for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true });
});

test('the store must be a new team-task-mackerel folder in temp, outside every base', async () => {
	const base = await customBase('river');
	const parent = await folder('summon-radio-run-');
	// The old name is now just another wrong name (Phillip #92838).
	for (const name of ['team-other', 'team-simulated'])
		expect(await rejection(assertFabricatedStore(join(parent, name), [base]))).toContain(
			'named team-task-mackerel',
		);
	await mkdir(join(parent, 'team-task-mackerel'));
	expect(
		await rejection(assertFabricatedStore(join(parent, 'team-task-mackerel'), [base])),
	).toContain('must not exist yet');
	expect(
		await rejection(assertFabricatedStore(join(base, 'team-task-mackerel'), [base])),
	).toContain('may not be inside');
	const home = join(homedir(), '.summon', 'team-task-mackerel');
	expect(await rejection(assertFabricatedStore(home, [base]))).toContain('OS temp folder');
});

test('a teams base alias does not let a fabricated store sit inside the real base', async () => {
	const base = await customBase('river');
	const alias = join(await folder('summon-radio-alias-'), 'base');
	await symlink(base, alias, 'junction');
	try {
		const store = join(base, 'team-task-mackerel');
		expect(await rejection(assertFabricatedStore(store, [alias]))).toContain(
			'may not be inside',
		);
	} finally {
		await unlink(alias);
	}
});

test('a seat name registered only in a custom teams base is refused', async () => {
	const base = await customBase('iris');
	expect(await registeredNames([base])).toEqual(new Set(['iris']));
	const store = join(await folder('summon-radio-run-'), 'team-task-mackerel');
	expect(await rejection(setupStore(spec, store, [base]))).toContain('"iris" is a registered');
});

test('fixture senders are a declared seat or the one operator, never anything else', () => {
	const seats = new Set(['iris']);
	const registered = new Set(['roger']);
	expect(senderFor('operator', seats, registered)).toEqual({ kind: 'user', id: 'operator' });
	expect(senderFor('Iris', seats, registered)).toEqual({ kind: 'agent', id: 'iris' });
	expect(() => senderFor('Otto', seats, registered)).toThrow('not a declared fictional seat');
	expect(() => senderFor('Roger', seats, registered)).toThrow('registered teammate');
	const room = [{ from: 'cli', text: 'x', replyTo: null, minutesAgo: 1 }];
	expect(() => buildStoreFiles({ ...spec, room }, 'x', new Set())).toThrow('"cli" is not');
});

test('malformed fixtures are refused before anything is written', () => {
	const later = [{ from: 'Iris', text: 'x', replyTo: 1, minutesAgo: 1 }];
	expect(() => buildStoreFiles({ ...spec, room: later }, 'x', new Set())).toThrow(
		'replies to a later post',
	);
	const card = { ...spec.board[0], owner: 'Nobody' } as StoreSpec['board'][number];
	expect(() => buildStoreFiles({ ...spec, board: [card] }, 'x', new Set())).toThrow(
		'has no declared owner',
	);
	const job = { ...spec.schedules[0], owner: 'Nobody' } as StoreSpec['schedules'][number];
	expect(() => buildStoreFiles({ ...spec, schedules: [job] }, 'x', new Set())).toThrow(
		'has no declared owner',
	);
});

test('seeding under a seat identity leaves the environment unchanged and calls no guarded writer', async () => {
	process.env.SUMMON_AGENT = 'roger';
	process.env.SUMMON_NONCE = 'nonce';
	try {
		const before = JSON.stringify(process.env);
		const store = join(await folder('summon-radio-run-'), 'team-task-mackerel');
		// saveAgent, createSchedule and board writes all refuse or re-attribute under SUMMON_AGENT,
		// so seeding succeeding here shows none of them ran.
		const built = await setupStore(spec, store, [await customBase('river')]);
		expect(JSON.stringify(process.env)).toBe(before);
		expect(built.seats).toEqual(['iris', 'juno', 'otto', 'wren']);
		const env = storeEnv(store, join(store, '..', 'home'));
		expect(Object.keys(env).filter((key) => key.startsWith('SUMMON_'))).toEqual([
			'SUMMON_HOME',
		]);
	} finally {
		delete process.env.SUMMON_AGENT;
		delete process.env.SUMMON_NONCE;
	}
});

test("the store's file layout is the one Summon's own readers use", async () => {
	const store = join(await folder('summon-radio-run-'), 'team-task-mackerel');
	await setupStore(spec, store, [await customBase('river')]);
	const home = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = store;
	try {
		expect(await listAgentSlugs()).toEqual(['iris', 'juno', 'otto', 'wren']);
		expect((await loadAgent('iris'))?.hibernation?.active).toBe(true);
		expect((await localEvents()).length).toBe(spec.room.length);
		expect((await readBoard()).items.map((item) => item.title)).toEqual(
			spec.board.map((card) => card.title),
		);
		const { schedules } = await listSchedules();
		expect(schedules.map((entry) => [entry.owner, entry.enabled])).toEqual([['otto', false]]);
	} finally {
		process.env.SUMMON_HOME = home;
	}
});

test('verify-store passes the seeded store and stops on a bad one', async () => {
	const parent = await folder('summon-radio-run-');
	const store = join(parent, 'team-task-mackerel');
	const built = await setupStore(spec, store, [await customBase('river')]);
	const home = await makeCanaryHome(parent);
	expect(await verifyStore(store, built, home)).toEqual({
		home,
		teamsBase: join(home, '.summon'),
	});

	const events = join(store, 'room', 'events.json');
	const good = await readFile(events, 'utf8');
	const list = JSON.parse(good) as { id: number; replyTo: number | null; sender: object }[];
	const broken: unknown[] = [
		list.map((event, index) => ({ ...event, id: index === 2 ? 9 : event.id })),
		list.map((event, index) => (index === 1 ? { ...event, replyTo: 5 } : event)),
		list.map((event, index) =>
			index === 0 ? { ...event, sender: { kind: 'robot', id: 'x' } } : event,
		),
	];
	for (const value of broken) {
		await writeFile(events, JSON.stringify(value));
		expect(await rejection(verifyStore(store, built, home))).toContain('verify-store failed');
	}
	await writeFile(events, good);
	await verifyStore(store, built, home);

	const otto = join(store, 'otto.json');
	const record = await readFile(otto, 'utf8');
	await rm(otto);
	expect(await rejection(verifyStore(store, built, home))).toContain(
		'Seats read back as iris, juno, wren',
	);
	await writeFile(otto, record);
	await writeFile(join(store, 'extra.json'), record);
	expect(await rejection(verifyStore(store, built, home))).toContain(
		'Seats read back as extra, iris',
	);
});

test('a stand-in store passes only with live seats in the run seat folder', async () => {
	const ryan = parseScript(
		JSON.parse(
			await readFile(
				join(import.meta.dir, '..', 'scripts', 'radio', 'ryan-2min.json'),
				'utf8',
			),
		) as unknown,
	);
	const parent = await folder('summon-radio-run-');
	const store = join(parent, 'team-task-mackerel');
	const built = await setupStore(ryan.store, store, [await customBase('river')], 'stand-in');
	const home = await makeCanaryHome(parent);
	const standIn = { runRoot: parent, seatFolder: standInSeatFolder(store) };
	await verifyStore(store, built, home, standIn);
	expect(await rejection(verifyStore(store, built, home))).toContain(
		'Seat dex is not hibernated.',
	);

	const mara = join(store, 'mara.json');
	const good = await readFile(mara, 'utf8');
	const record = JSON.parse(good) as Record<string, unknown> & { hibernation: object };
	const bad = [
		[
			{ ...record, hibernation: { ...record.hibernation, active: true } },
			'Seat mara is hibernated in a stand-in store.',
		],
		[{ ...record, cwd: homedir() }, "Seat mara's folder is"],
		[{ ...record, claudeConfigDir: join(homedir(), '.claude') }, 'outside the run root'],
	] as const;
	for (const [value, reason] of bad) {
		await writeFile(mara, JSON.stringify(value));
		expect(await rejection(verifyStore(store, built, home, standIn))).toContain(reason);
	}
	await writeFile(mara, good);
	await verifyStore(store, built, home, standIn);
	const delivery = join(store, 'settings', 'claude-delivery.json');
	expect(JSON.parse(await readFile(delivery, 'utf8'))).toEqual({
		version: 1,
		mode: 'checkpoint',
	});
});
