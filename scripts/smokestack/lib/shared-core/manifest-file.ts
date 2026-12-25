// smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
// smokestack; every repository that takes it holds a byte-identical copy.

import { posix } from 'node:path';

import type { DeclaredTargets, DiscoveredTargets, SharedCoreFile } from './manifest.ts';

function fail(message: string): never {
	throw new Error(`shared-core-manifest.json: ${message}`);
}

/** A group's `targets`, validated (manifest.ts DeclaredTargets and DiscoveredTargets). */
export function asTargets(raw: unknown, where: string): DeclaredTargets | DiscoveredTargets {
	if (raw === null || typeof raw !== 'object') fail(`${where} targets must be an object.`);
	const targets = raw as Record<string, unknown>;
	if (targets['model'] === 'declared') {
		if (Object.keys(targets).length !== 1) fail(`${where} declared targets take no other key.`);
		return { model: 'declared' };
	}
	if (targets['model'] === 'discovered') {
		const marker = targets['marker'];
		if (marker !== undefined && (typeof marker !== 'string' || marker.length === 0)) {
			fail(`${where} discovered marker must be a non-empty path when present.`);
		}
		return { model: 'discovered', ...(typeof marker === 'string' ? { marker } : {}) };
	}
	return fail(`${where} targets.model must be 'declared' or 'discovered'.`);
}

/**
 * Refuses a path a lock could not hold. Every manifest path ends up in a lock key, and the lock
 * reader rejects a key with a backslash, so a path accepted here would produce a lock its own
 * reader calls corrupt. Absolute and `..` paths would reach outside the repository, and an
 * unnormalized one would key the same file twice. A root may be `.`.
 */
export function assertLockablePath(value: string, where: string): void {
	const reason = unlockableReason(value);
	if (reason !== null) fail(`${where} path '${value}' ${reason}; use a relative path with /.`);
}

function unlockableReason(value: string): null | string {
	if (value.includes('\\')) return 'contains a backslash';
	if (posix.isAbsolute(value) || /^[A-Za-z]:/u.test(value)) return 'is absolute';
	if (value.split('/').includes('..')) return 'leaves the repository with ..';
	if (posix.normalize(value) !== value || value.endsWith('/')) {
		return `is not in normal form (${posix.normalize(value)})`;
	}
	return null;
}

/**
 * Reads one file entry of a group from the manifest's raw JSON. Throws on anything unverifiable.
 * `past` is true only for a manifest read at a past commit, the one place a release's own shape
 * may differ from today's.
 */
export function asFile(raw: unknown, where: string, past = false): SharedCoreFile {
	if (raw === null || typeof raw !== 'object') fail(`${where} must be an object.`);
	const file = raw as Record<string, unknown>;
	const source = file['source'];
	if (typeof source !== 'string' || source.length === 0) {
		fail(`${where} needs a non-empty source.`);
	}
	const disposition = file['disposition'];
	if (disposition !== 'seeded' && disposition !== 'synced') {
		fail(`${where} disposition must be 'seeded' or 'synced'.`);
	}

	const variants = variantsOf(file, source, where, past);

	// Only a seeded file may need a package.json of its own. Locks record synced files alone
	// (expected.ts), so a synced file left out where package.json is absent would make the lock
	// list a file the check never compares. The one use today is the Bun shim beside shell guards
	// that run under plain bash.
	const requiresPackageJson = file['requiresPackageJson'];
	if (requiresPackageJson !== undefined) {
		if (requiresPackageJson !== true) fail(`${where} requiresPackageJson must be true.`);
		if (disposition !== 'seeded') {
			fail(`${where} requiresPackageJson is for seeded files only.`);
		}
	}
	const target = file['target'];
	if (target !== undefined && (typeof target !== 'string' || target.length === 0)) {
		fail(`${where} target must be a non-empty string when present.`);
	}
	assertLockablePath(source, `${where} source`);
	if (typeof target === 'string') assertLockablePath(target, `${where} target`);

	return {
		disposition,
		source,
		...(requiresPackageJson === true ? { requiresPackageJson: true } : {}),
		...(typeof target === 'string' ? { target } : {}),
		...(variants === undefined ? {} : { variants }),
	};
}

/**
 * One variant of a file: installed where the target's package.json defines every script it
 * requires. A file with variants installs, at its one target path, the first variant whose
 * requirements the target meets (owner.ts resolveSource).
 */
export interface FileVariant {
	requiresScripts: string[];
	source: string;
}

/**
 * The file's variant table, or undefined for a file with one source. A hook that calls a script
 * the repository does not define fails every commit instead of guarding it, so each variant calls
 * only the scripts it requires, and the table must leave no target without one.
 */
function variantsOf(
	file: Record<string, unknown>,
	source: string,
	where: string,
	past: boolean,
): FileVariant[] | undefined {
	const pastShape = file['fallbackSource'] !== undefined || file['requiresScripts'] !== undefined;
	if (pastShape && file['variants'] !== undefined) {
		fail(`${where} declares both a variants table and the fallbackSource shape.`);
	}
	if (pastShape) {
		if (past) return pastVariants(file, source, where);
		fail(
			`${where} declares requiresScripts and fallbackSource, the shape releases up to 1.1.15 ` +
				'used. Declare a variants table instead.',
		);
	}
	return file['variants'] === undefined ? undefined : asVariants(file['variants'], source, where);
}

/**
 * A live variant table. Its order is the selection order, so it must hold every combination of
 * its scripts exactly once, most required scripts first, starting with the file's own `source`.
 * Then the first variant a target satisfies is the one that matches its scripts exactly, and no
 * variant is unreachable.
 */
function asVariants(raw: unknown, source: string, where: string): FileVariant[] {
	if (!Array.isArray(raw) || raw.length < 2) fail(`${where} variants must list at least two.`);
	const variants = raw.map((entry, i) => asVariant(entry, `${where} variant ${String(i)}`));
	if (variants[0]?.source !== source) {
		fail(`${where} variants must start with the file's own source '${source}'.`);
	}
	if (new Set(variants.map((variant) => variant.source)).size !== variants.length) {
		fail(`${where} two variants share a source.`);
	}
	const scripts = [...new Set(variants.flatMap((variant) => variant.requiresScripts))].sort();
	const seen = new Set<string>();
	let previous = scripts.length;
	for (const variant of variants) {
		const key = [...variant.requiresScripts].sort().join(' ');
		if (seen.has(key)) fail(`${where} two variants require [${key}].`);
		if (variant.requiresScripts.length > previous) {
			fail(`${where} variants must run from most required scripts to fewest.`);
		}
		seen.add(key);
		previous = variant.requiresScripts.length;
	}
	const combinations = 2 ** scripts.length;
	if (seen.size !== combinations) {
		fail(
			`${where} variants cover ${String(seen.size)} of the ${String(combinations)} ` +
				`combinations of ${scripts.join(', ')}; each needs exactly one variant.`,
		);
	}
	return variants;
}

function asVariant(raw: unknown, where: string): FileVariant {
	if (raw === null || typeof raw !== 'object') fail(`${where} must be an object.`);
	const { requiresScripts, source } = raw as Record<string, unknown>;
	if (typeof source !== 'string' || source.length === 0) fail(`${where} needs a source.`);
	assertLockablePath(source, `${where} source`);
	if (!Array.isArray(requiresScripts) || requiresScripts.some((s) => typeof s !== 'string')) {
		fail(`${where} requiresScripts must be an array of script names.`);
	}
	const names = requiresScripts as string[];
	if (new Set(names).size !== names.length) fail(`${where} names a script twice.`);
	return { requiresScripts: names, source };
}

/**
 * The variant table of a file entry in a release up to 1.1.15, read only from a manifest at a past
 * commit (manifest.ts parseManifestAt). Those releases declared `source` with `requiresScripts`
 * and a `fallbackSource`: `source` where the target defines every required script, the fallback
 * otherwise. As a table that is those two entries in that order, which keeps that meaning.
 */
function pastVariants(file: Record<string, unknown>, source: string, where: string): FileVariant[] {
	const { fallbackSource, requiresScripts } = file;
	if (
		!Array.isArray(requiresScripts) ||
		requiresScripts.length === 0 ||
		requiresScripts.some((s) => typeof s !== 'string') ||
		typeof fallbackSource !== 'string' ||
		fallbackSource.length === 0
	) {
		fail(`${where} must declare requiresScripts and fallbackSource together.`);
	}
	assertLockablePath(fallbackSource, `${where} fallbackSource`);
	return [
		{ requiresScripts: requiresScripts as string[], source },
		{ requiresScripts: [], source: fallbackSource },
	];
}
