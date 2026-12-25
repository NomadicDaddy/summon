/**
 * The step cache: a step whose last pass was recorded is replayed, not run, when nothing it
 * depends on has changed since.
 *
 * What a pass depends on is its key and its inputs. The key is the runner's own source, the Bun
 * version, the program search path (PATH and PATHEXT, which decide whose bash or git a step's
 * names reach), the step's argument list (and package.json's scripts for a `bun run` step, whose
 * script is what runs), the values of the environment keys the key includes (with
 * them the repository's .env files, env.ts), and the commit for a step keyed on it. The inputs are
 * the path and content of every file its cache block resolves to (cache-inputs.ts). A replay also
 * needs the step's declared outputs to be on disk.
 *
 * The key and inputs are resolved before the step runs and again after it exits 0, and the two
 * snapshots must agree. When they differ, or the second cannot be taken, the step checked a tree
 * that is no longer the one being gated: it fails, and its pass is not recorded. Only the two
 * snapshots are compared, so a change undone before the second is not seen.
 *
 * A step that fails, or whose tree moved while it ran, loses its entry. `--force` runs every step
 * and still records what passes. Only steps run here are cached: the check against the lock is made
 * before the steps, by preflight.ts, on every run.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Step } from './config.ts';

import {
	type CachedSpec,
	collectInputs,
	hashFiles,
	outputShortfall,
	type Producers,
} from './cache-inputs.ts';
import { type Entry, type KeyParts, readStore, writeStore } from './cache-store.ts';
import { dotenvState } from './env.ts';

interface Snapshot {
	inputs: Record<string, string>;
	key: KeyParts;
}

/** Why a step under `onSkip: "fail"` is never replayed or recorded, though its tree is compared. */
const REQUIRED = 'its gate must not skip (onSkip "fail")';

/** `unknown-tree`: the key or inputs moved while the step ran, or could not be read again. */
type Recorded =
	{ kind: 'not-recorded' | 'recorded'; note: string } | { kind: 'unknown-tree'; why: string };

type Assessment =
	{ before: null | Snapshot; reason: string; replay: false } | { reason: string; replay: true };

export interface CacheSession {
	/**
	 * Whether the step would replay, and the snapshot a run records against. With `statusOnly`,
	 * nothing will run, so a step that misses on its key alone is answered before its inputs are
	 * hashed, and its `before` is null.
	 */
	assess: (step: Step, options?: { statusOnly?: boolean }) => Promise<Assessment>;
	/** Drops the step's entry: it ran and did not pass. */
	forget: (step: Step) => void;
	/** Called after the step exited 0: its pass recorded, not recorded and why, or its tree moved. */
	record: (step: Step, before: Snapshot) => Promise<Recorded>;
	/** Why a cache file present could not be used, or null. */
	storeNote: null | string;
}

function sha256(parts: readonly (string | Uint8Array)[]): string {
	const hasher = new Bun.CryptoHasher('sha256');
	for (const part of parts) hasher.update(part).update('\0');
	return hasher.digest('hex');
}

/**
 * A `bun run` step runs what package.json's script says, not what its argument list says, and a
 * script may run another, so such a step is keyed on the whole scripts block. Null otherwise.
 */
function scriptsKey(root: string, argv: readonly string[]): null | string {
	// Bun's own flags may come before `run` (`bun --bun run x`), so any `run` after `bun` counts. A
	// step that merely passes the word to a file is keyed as well, which can only withhold a replay.
	// The key reads the repository root's package.json: a step that runs another directory's
	// script (`bun --cwd dir run x`) must list dir/package.json among its cache inputs.
	if (argv[0] !== 'bun' || !argv.slice(1).includes('run')) return null;
	const manifest: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const scripts =
		manifest !== null && typeof manifest === 'object' && 'scripts' in manifest
			? manifest.scripts
			: null;
	return sha256([JSON.stringify(scripts ?? null)]);
}

/** The runner's version is its source: an edit to it, in the owner or a consumer, invalidates. */
function runnerVersion(): string {
	const library = readdirSync(import.meta.dir)
		.filter((name) => name.endsWith('.ts'))
		.sort()
		.map((name) => [`lib/smokestack/${name}`, join(import.meta.dir, name)] as const);
	const entry = ['smokestack.ts', join(import.meta.dir, '..', '..', 'smokestack.ts')] as const;
	return sha256([entry, ...library].flatMap(([name, path]) => [name, readFileSync(path)]));
}

/** An environment value as a key holds it: unset is the bare name, so unset and empty differ. */
function keyedValue(name: string): string {
	const value = process.env[name];
	return value === undefined ? name : `${name}=${value}`;
}

/**
 * The program search path, keyed whatever `env.pass` says: a pass recorded where one bash comes
 * first on PATH says nothing about a shell where another does.
 */
function searchPathKey(): string {
	return sha256(['PATH', 'PATHEXT'].map(keyedValue));
}

function revisionOf(root: string): string {
	const run = Bun.spawnSync(['git', '-C', root, 'rev-parse', 'HEAD'], {
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	if (run.exitCode !== 0) throw new Error('there is no commit to key it on');
	return run.stdout.toString().trim();
}

function inputChange(was: Record<string, string>, now: Record<string, string>): null | string {
	const paths = [...new Set([...Object.keys(was), ...Object.keys(now)])].sort();
	const changed = paths.filter((path) => was[path] !== now[path]);
	const [first] = changed;
	if (first === undefined) return null;
	const how =
		was[first] === undefined ? 'added' : now[first] === undefined ? 'removed' : 'changed';
	const more = changed.length > 1 ? ` (and ${changed.length - 1} more)` : '';
	return `input ${first} ${how}${more}`;
}

/**
 * What moved while a step ran, inputs read first so a key change never hides a changed path, and
 * both named when both moved. Null when the two snapshots agree.
 */
function midRunChange(before: Snapshot, after: Snapshot): null | string {
	const key = keyChange(before.key, after.key);
	const inputs = inputChange(before.inputs, after.inputs);
	if (key !== null && inputs !== null) return `${key} and ${inputs}`;
	return inputs ?? key;
}

/** The first part of the key that differs, or null. */
function keyChange(was: KeyParts, now: KeyParts): null | string {
	if (was.runner !== now.runner) return 'the runner changed';
	if (was.bun !== now.bun) return `Bun changed (${was.bun} to ${now.bun})`;
	if (was.path !== now.path) return 'the program search path changed (PATH or PATHEXT)';
	if (JSON.stringify(was.argv) !== JSON.stringify(now.argv)) return 'the command changed';
	if (was.scripts !== now.scripts) return "package.json's scripts changed";
	if (was.env !== now.env) return 'the keyed environment changed (a value or a .env file)';
	if (was.revision !== now.revision) return 'the commit changed';
	return null;
}

export interface CacheOptions {
	force: boolean;
	/**
	 * The environment keys whose values every key includes: the config's `env.pass`, the whole of
	 * what a step is handed besides the runner's mark (env.ts). Empty when the config has no list:
	 * a step then inherits the whole environment, nothing says which of it a result depends on,
	 * and a step that depends on any of it besides the search path (always keyed) must be marked
	 * uncacheable. Not empty, the key also covers the repository's .env files (env.ts).
	 */
	keyedEnv: readonly string[];
	/** Every qc step, so a step that reads another's outputs can find them. */
	qc: readonly Step[];
	root: string;
}

export function openCache(options: CacheOptions): CacheSession {
	const { force, root } = options;
	const store = readStore(root);
	const runner = runnerVersion();
	const producers: Producers = new Map(
		options.qc.flatMap((step) =>
			step.cache?.state === 'cached' ? [[step.name, step.cache.outputs] as const] : [],
		),
	);

	const keyOf = (step: Step, cache: CachedSpec): KeyParts => {
		// With a list, the .env files a step's own processes may load are keyed beside the values
		// (env.ts).
		const values = options.keyedEnv.map(keyedValue);
		const dotenv = options.keyedEnv.length > 0 ? dotenvState(root) : [];
		const env = sha256([...values, ...dotenv]);
		const revision = cache.keyOnRevision ? revisionOf(root) : null;
		const scripts = scriptsKey(root, step.run);
		return {
			argv: step.run,
			bun: Bun.version,
			env,
			path: searchPathKey(),
			revision,
			runner,
			scripts,
		};
	};
	const inputsOf = async (cache: CachedSpec): Promise<Record<string, string>> =>
		hashFiles(root, await collectInputs(root, cache, producers));
	const snapshot = async (step: Step, cache: CachedSpec): Promise<Snapshot> => {
		const key = keyOf(step, cache);
		return { inputs: await inputsOf(cache), key };
	};
	/** Why a step runs whatever its inputs hold: forced, required, never passed, or a new key. */
	const cheapMiss = (step: Step, key: KeyParts): null | string => {
		if (force) return '--force';
		// A step that must not skip never replays: an input outside its key could be gone now.
		if (step.onSkip === 'fail') return REQUIRED;
		const entry = store.entries.get(step.name);
		if (entry === undefined) return 'no pass recorded';
		return keyChange(entry.key, key);
	};
	const save = (): void => {
		writeStore(root, store.entries);
	};

	return {
		assess: async (step, { statusOnly = false } = {}) => {
			const cache = step.cache;
			if (cache === null) return { before: null, reason: 'no cache declared', replay: false };
			if (cache.state === 'uncacheable') {
				return { before: null, reason: `uncacheable: ${cache.reason}`, replay: false };
			}
			const unkeyed = (err: unknown): Assessment => {
				const why = err instanceof Error ? err.message : String(err);
				return { before: null, reason: `cannot be keyed: ${why}`, replay: false };
			};
			let key: KeyParts;
			try {
				key = keyOf(step, cache);
			} catch (err) {
				return unkeyed(err);
			}
			// The key is cheap and the inputs are not. A step that runs needs its inputs anyway, as
			// the before-copy it records; a status view does not, so a cheap miss ends it here.
			const miss = cheapMiss(step, key);
			if (miss !== null && statusOnly) return { before: null, reason: miss, replay: false };
			let before: Snapshot;
			try {
				before = { inputs: await inputsOf(cache), key };
			} catch (err) {
				return unkeyed(err);
			}
			if (miss !== null) return { before, reason: miss, replay: false };
			// cheapMiss already answered a missing entry; this read is for the type of `entry`.
			const entry = store.entries.get(step.name);
			if (entry === undefined) return { before, reason: 'no pass recorded', replay: false };
			let changed: null | string;
			try {
				changed =
					inputChange(entry.inputs, before.inputs) ??
					outputShortfall(root, cache.outputs);
			} catch (err) {
				// An output removed or locked (EBUSY on Windows) between its glob and its stat or
				// read is an output not vouched for: the step runs, and the run goes on.
				const why = err instanceof Error ? err.message : String(err);
				return { before, reason: `cannot check outputs: ${why}`, replay: false };
			}
			if (changed !== null) return { before, reason: changed, replay: false };
			return { reason: `unchanged since ${entry.recordedAt}`, replay: true };
		},
		forget: (step) => {
			if (store.entries.delete(step.name)) save();
		},
		record: async (step, before) => {
			const cache = step.cache;
			if (cache?.state !== 'cached') {
				return { kind: 'not-recorded', note: 'pass not recorded: the step is not cached' };
			}
			const moved = (why: string): Recorded => {
				store.entries.delete(step.name);
				save();
				return { kind: 'unknown-tree', why };
			};
			let after: Snapshot;
			try {
				after = await snapshot(step, cache);
			} catch (err) {
				const read = err instanceof Error ? err.message : String(err);
				return moved(`its inputs could not be read again (${read})`);
			}
			const changed = midRunChange(before, after);
			if (changed !== null) return moved(`${changed} while it ran`);
			if (step.onSkip === 'fail')
				return { kind: 'not-recorded', note: `pass not recorded: ${REQUIRED}` };
			const entry: Entry = { ...after, recordedAt: new Date().toISOString() };
			store.entries.set(step.name, entry);
			save();
			return { kind: 'recorded', note: 'pass recorded' };
		},
		storeNote: store.note,
	};
}
