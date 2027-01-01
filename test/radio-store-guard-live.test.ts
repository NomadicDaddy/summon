// guardStore's own link walk on a store with live seats (Roger #92524): store-write and the stand-in
// run it before their snapshots, so a seat's lock file can vanish there too. Through the normal
// entry point, on a run root the player makes: with liveSeats the roster's runtime folders forgive
// it, and outside them the walk starts over (Phillip #130263); without, it still stops the guard. fs
// is stopped at the real call.
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { guardStore } from '../scripts/radio/store-guard.ts';
import { listAgentSlugs } from '../src/store.ts';
import { cleanUp, makeRun, type Run, SLOW } from './radio-stand-in-fixture.ts';

const realLstat = fs.lstat;
const saved = new Map<string, string | undefined>();
afterEach(() => {
	mock.restore();
	for (const [key, value] of saved) putEnv(key, value);
	saved.clear();
});
afterAll(cleanUp);

/** Set one process variable, or remove it for undefined. */
function putEnv(key: string, value: string | undefined): void {
	if (value === undefined) Reflect.deleteProperty(process.env, key);
	else process.env[key] = value;
}

/** Set (or, for undefined, remove) process variables until the test ends. */
function setEnv(values: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(values)) {
		if (!saved.has(key)) saved.set(key, process.env[key]);
		putEnv(key, value);
	}
}

/** This process placed in the run, as the player places store-write: canary home, SUMMON_HOME. */
function enter(run: Run): void {
	setEnv({
		USERPROFILE: run.home,
		HOME: run.home,
		SUMMON_HOME: run.store,
		SUMMON_TEAMS_HOME: undefined,
		SUMMON_AGENT: undefined,
		SUMMON_NONCE: undefined,
	});
}

/** lstat, removing `path` just before its own read the first time it is asked for. */
function vanishOnRead(path: string): void {
	let done = false;
	spyOn(fs, 'lstat').mockImplementation(
		new Proxy(realLstat, {
			apply(target, receiver: unknown, args: unknown[]) {
				const read = (): unknown => Reflect.apply(target, receiver, args);
				if (done || String(args[0]) !== path) return read();
				done = true;
				return fs.rm(path).then(read);
			},
		}),
	);
}

/** The guard's rejection as text, or 'resolved'. */
async function guardError(run: Run, liveSeats: boolean): Promise<string> {
	const options = { runRoot: run.root, store: run.store, move: false, liveSeats };
	return guardStore({ ...options, env: { SUMMON_HOME: run.store } }).then(
		() => 'resolved',
		(error: unknown) => String(error),
	);
}

/** A run with a lock file in a roster seat's runtime folder, and one in room/. */
async function liveRun(): Promise<{ run: Run; seatLock: string; roomLock: string }> {
	const run = await makeRun();
	enter(run);
	const slug = (await listAgentSlugs())[0] ?? '';
	expect(slug).not.toBe('');
	await fs.mkdir(join(run.store, 'runtime', slug), { recursive: true });
	const seatLock = join(run.store, 'runtime', slug, 'response-watchdog.json.lock');
	const roomLock = join(run.store, 'room', 'events.json.lock');
	await fs.writeFile(seatLock, '');
	await fs.writeFile(roomLock, '');
	return { run, seatLock, roomLock };
}

test(
	"with liveSeats, a seat's lock vanishing in the guard's walk is forgiven",
	async () => {
		const { run, seatLock } = await liveRun();
		vanishOnRead(seatLock);
		expect(await guardError(run, true)).toBe('resolved');
	},
	SLOW,
);

test(
	'without liveSeats a vanishing entry still stops the guard',
	async () => {
		const { run, seatLock, roomLock } = await liveRun();
		vanishOnRead(seatLock);
		expect(await guardError(run, false)).toContain('ENOENT');
		mock.restore();
		vanishOnRead(roomLock);
		expect(await guardError(run, false)).toContain('ENOENT');
	},
	SLOW,
);

test(
	'with liveSeats the guard looks again after a lock outside the seat folders vanished',
	async () => {
		const { run, roomLock } = await liveRun();
		vanishOnRead(roomLock);
		expect(await guardError(run, true)).toBe('resolved');
		mock.restore();
		// Looking again doesn't make up for a file the store needs.
		vanishOnRead(join(run.store, 'room', 'events.json'));
		expect(await guardError(run, true)).toContain('the store has no');
	},
	SLOW,
);

test(
	"the Team Window's folder is forgiven with liveSeats and strict without (Roger #92608)",
	async () => {
		const run = await makeRun();
		enter(run);
		const window = join(run.store, 'runtime', 'team-window');
		await fs.mkdir(window, { recursive: true });
		const cursor = join(window, 'mention-cursor.txt');
		await fs.writeFile(cursor, '7');
		vanishOnRead(cursor);
		expect(await guardError(run, true)).toBe('resolved');
		mock.restore();
		await fs.writeFile(cursor, '7');
		vanishOnRead(cursor);
		expect(await guardError(run, false)).toContain('ENOENT');
	},
	SLOW,
);
