// The store walk with live seats (take on fc7542c, #92513): a seat's lock file can be removed between
// its folder's listing and its own read. Under a roster seat's runtime folder, already exempt from
// the comparison, the walk leaves it out. Anywhere else in a live store the whole walk starts over, at
// most five times (Phillip #130263), and with no seats it still throws (Roger #92518). No production test hook: fs is stopped at the real call.
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { integrationsEntries, unexpectedChanges, walkStore } from '../scripts/radio/store-guard.ts';

const roots: string[] = [];
afterEach(async () => {
	mock.restore();
	await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

/** A store with a seat folder holding a lock file and a heartbeat, and a Room file. */
async function store(): Promise<{ root: string; seat: string; lock: string }> {
	const root = await fs.mkdtemp(join(tmpdir(), 'radio-walk-'));
	roots.push(root);
	const seat = join(root, 'runtime', 'lio');
	await fs.mkdir(seat, { recursive: true });
	await fs.mkdir(join(root, 'room'));
	await fs.writeFile(join(root, 'room', 'events.json'), '[]');
	await fs.writeFile(join(seat, 'heartbeat.json'), '{}');
	const lock = join(seat, 'response-watchdog.json.lock');
	await fs.writeFile(lock, '');
	return { root, seat, lock };
}

// Taken before any spy replaces them, so a wrapper never calls itself.
const realLstat = fs.lstat;
const realReaddir = fs.readdir;

/** `original`, running `first` before the real call whenever its path argument is `path`. */
function before<T extends (...args: never[]) => unknown>(
	original: T,
	path: string,
	first: () => Promise<unknown>,
): T {
	return new Proxy(original, {
		apply(target, receiver: unknown, args: unknown[]) {
			if (String(args[0]) !== path) {
				const result: unknown = Reflect.apply(target, receiver, args);
				return result;
			}
			return first().then(() => {
				const result: unknown = Reflect.apply(target, receiver, args);
				return result;
			});
		},
	});
}

/** The walk's entries without their size and time. */
function names(paths: readonly string[]): string[] {
	return paths.map((path) => path.split(' ')[0] ?? '');
}

/** The walk's rejection as text, or 'resolved'. */
async function walkError(root: string, seats?: readonly string[]): Promise<string> {
	return walkStore(root, seats).then(
		() => 'resolved',
		(error: unknown) => String(error),
	);
}

test('a seat file removed between the listing and its read is left out, and the rest is listed', async () => {
	const { root, lock } = await store();
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, lock, () => fs.rm(lock)));
	expect(names(await walkStore(root, ['lio']))).toEqual([
		`room${sep}`,
		join('room', 'events.json'),
		`runtime${sep}`,
		join('runtime', 'lio') + sep,
		join('runtime', 'lio', 'heartbeat.json'),
	]);
});

test('a seat folder removed before its own listing is kept as an empty folder', async () => {
	const { root, seat } = await store();
	spyOn(fs, 'readdir').mockImplementation(
		before(realReaddir, seat, () => fs.rm(seat, { recursive: true })),
	);
	expect(names(await walkStore(root, ['lio']))).toEqual([
		`room${sep}`,
		join('room', 'events.json'),
		`runtime${sep}`,
		join('runtime', 'lio') + sep,
	]);
});

test('a missing store still throws, and so does any error other than a removed path', async () => {
	const { root, lock } = await store();
	expect(await walkError(join(root, 'absent'))).toContain('ENOENT');
	const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, lock, () => Promise.reject(denied)));
	expect(await walkError(root, ['lio'])).toContain('EACCES');
});

/** Count how often the store's own folder is listed: once for each walk. */
function countWalks(root: string): () => number {
	let walks = 0;
	spyOn(fs, 'readdir').mockImplementation(
		before(realReaddir, root, () => {
			walks++;
			return Promise.resolve();
		}),
	);
	return () => walks;
}

test('outside a seat folder a removed entry starts the whole walk over', async () => {
	// The take of 2027-01-01: another session's lock candidate ended Dex at the start.
	const { root } = await store();
	const name = 'session-history.lock.1cde2190-ca9f-4acf-a203-6d6f3eccfc3d.pending';
	const candidate = join(root, name);
	await fs.writeFile(candidate, '');
	const added = join(root, 'room', 'added.json');
	const walks = countWalks(root);
	spyOn(fs, 'lstat').mockImplementation(
		before(realLstat, candidate, async () => {
			await fs.rm(candidate);
			await fs.writeFile(added, '');
		}),
	);
	const walked = names(await walkStore(root, ['lio']));
	expect(walks()).toBe(2);
	expect(walked).not.toContain(name);
	// What came in between is seen, so the answer is one complete walk and not a patched one.
	expect(walked).toContain(join('room', 'added.json'));
});

test('an entry that is gone in every walk stops it after five new starts', async () => {
	const { root } = await store();
	const name = join('room', 'events.json');
	const gone = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
	const walks = countWalks(root);
	spyOn(fs, 'lstat').mockImplementation(
		before(realLstat, join(root, name), () => Promise.reject(gone)),
	);
	expect(await walkError(root, ['lio'])).toContain('ENOENT');
	expect(walks()).toBe(6);
});

test('a link that appears before the new start is refused', async () => {
	const { root } = await store();
	const lock = join(root, 'session-history.lock');
	await fs.writeFile(lock, '');
	spyOn(fs, 'lstat').mockImplementation(
		before(realLstat, lock, async () => {
			await fs.rm(lock, { recursive: true });
			await fs.symlink(join(root, 'runtime'), join(root, 'room', 'link'), 'junction');
		}),
	);
	expect(await walkError(root, ['lio'])).toContain('link or junction');
});

test('with no seats a removed entry throws at once, and other errors never start over', async () => {
	const { root, lock } = await store();
	const walks = countWalks(root);
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, lock, () => fs.rm(lock)));
	expect(await walkError(root)).toContain('ENOENT');
	expect(walks()).toBe(1);
	const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
	const events = join(root, 'room', 'events.json');
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, events, () => Promise.reject(denied)));
	expect(await walkError(root, ['lio'])).toContain('EACCES');
	expect(walks()).toBe(2);
});

test('a file left out of one walk still counts as a change outside a seat folder', () => {
	const room = join('room', 'events.json');
	const lock = join('runtime', 'lio', 'response-watchdog.json.lock');
	expect(unexpectedChanges([`${room} 2 1`], [], null, ['lio'])).toEqual([`${room} 2 1`]);
	expect(unexpectedChanges([`${lock} 0 1`], [], null, ['lio'])).toEqual([]);
});

test("the Team Window's own folder is live: its changes and its vanished files don't count", async () => {
	// Plan r5.4 (Morticia #92606): the window saves its mention cursor there, and Chromium keeps
	// its profile there. Its other writes stay strict.
	const window = join('runtime', 'team-window');
	const changed = [
		`${join(window, 'mention-cursor.txt')} 1 2`,
		`${join(window, 'Local Storage', 'leveldb', '000003.log')} 9 2`,
	];
	expect(unexpectedChanges([], changed, null, ['lio'])).toEqual([]);
	const strict = [
		`${join('runtime', 'team-windowx', 'a')} 1 2`,
		`${join('logs', 'session-history.json')} 1 2`,
		`${join('settings', 'operator-view.json')} 1 2`,
	];
	expect(unexpectedChanges([], strict, null, ['lio'])).toEqual(strict);
	// A roster given, even an empty one, is a live store: the window runs without seats too.
	expect(unexpectedChanges([], changed, null, [])).toEqual([]);

	const { root } = await store();
	const cursor = join(root, window, 'mention-cursor.txt');
	await fs.mkdir(join(root, window));
	await fs.writeFile(cursor, '7');
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, cursor, () => fs.rm(cursor)));
	expect(names(await walkStore(root, []))).toContain(`${window}${sep}`);
	// No roster given at all: the strict walk (Roger #92608).
	await fs.writeFile(cursor, '7');
	expect(await walkError(root)).toContain('ENOENT');
});

test('a link in the window folder is refused, and a lookalike folder is strict', async () => {
	const { root } = await store();
	const window = join(root, 'runtime', 'team-window');
	await fs.mkdir(window);
	await fs.symlink(join(root, 'room'), join(window, 'profile'), 'junction');
	expect(await walkError(root, ['lio'])).toContain('link or junction');
	await fs.rm(join(window, 'profile'));
	const lookalike = join(root, 'runtime', 'team-windowx', 'a.lock');
	await fs.mkdir(join(root, 'runtime', 'team-windowx'));
	await fs.writeFile(lookalike, '');
	// Nothing is left out there: the walk starts over, as it doesn't for a live folder's file.
	const walks = countWalks(root);
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, lookalike, () => fs.rm(lookalike)));
	expect(await walkError(root, ['lio'])).toBe('resolved');
	expect(walks()).toBe(2);
	const live = join(window, 'a.lock');
	await fs.writeFile(live, '');
	spyOn(fs, 'lstat').mockImplementation(before(realLstat, live, () => fs.rm(live)));
	expect(await walkError(root, ['lio'])).toBe('resolved');
	expect(walks()).toBe(3);
});

test('integrations/ counts as content only when something is in it, read from a real walk', async () => {
	// Plan r5.6: the seats' mail watchers create integrations/ empty (src/mail-watcher.ts).
	const { root } = await store();
	expect(integrationsEntries(await walkStore(root))).toEqual([]);
	await fs.mkdir(join(root, 'integrations'));
	expect(integrationsEntries(await walkStore(root))).toEqual([]);
	await fs.mkdir(join(root, 'integrations', 'x'));
	expect(names(integrationsEntries(await walkStore(root)))).toEqual([
		`${join('integrations', 'x')}${sep}`,
	]);
	await fs.writeFile(join(root, 'integrations', 'telegram.json'), '{}');
	expect(names(integrationsEntries(await walkStore(root)))).toContain(
		join('integrations', 'telegram.json'),
	);
	// Roger #92743: a file named integrations is neither absent nor an empty folder.
	await fs.rm(join(root, 'integrations'), { recursive: true });
	await fs.writeFile(join(root, 'integrations'), '{}');
	expect(names(integrationsEntries(await walkStore(root)))).toEqual(['integrations']);
	// Roger #92767: the walk writes `String(mtimeMs)`, which a pre-1970 time makes negative and a
	// far one writes in exponent form. Windows wraps a negative utimes, so these use the walk's form.
	for (const mtime of ['-86400000', '-0.5', '1.5e+21'])
		expect(integrationsEntries([`integrations 2 ${mtime}`])).toEqual([
			`integrations 2 ${mtime}`,
		]);
	// Lookalike names beside it are not integrations/, spaces included.
	await fs.rm(join(root, 'integrations'));
	await fs.mkdir(join(root, 'integrationsx'));
	await fs.writeFile(join(root, 'integrationsx', 'a'), '');
	await fs.writeFile(join(root, 'integrations 1 2'), '');
	await fs.mkdir(join(root, 'integrations a b'));
	expect(integrationsEntries(await walkStore(root))).toEqual([]);
});
