import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { RetiredLockProof } from './retired-lock-proof.ts';

import { missing } from './mail-files.ts';
import { proveRetiredLocks, sameRetiredLock } from './retired-lock-proof.ts';

function digest(content: Uint8Array | string): string {
	return createHash('sha256').update(content).digest('hex');
}

async function info(path: string) {
	return lstat(path, { bigint: true }).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
}

async function checkPaths(canonical: string, backup: string, proof: RetiredLockProof) {
	if (basename(backup) !== '.retired-locks-v1.sqlite' || canonical === backup)
		throw new Error('Lock backup must use its dedicated database name.');
	for (const directory of [dirname(canonical), dirname(backup)])
		if (resolve(directory) !== directory || (await realpath(directory)) !== directory)
			throw new Error('Lock retirement requires exact, unlinked directory paths.');
	if (
		!/^[a-f0-9]{64}$/.test(proof.sha256) ||
		!Number.isSafeInteger(proof.bytes) ||
		proof.bytes < 1 ||
		proof.bytes > 4096 ||
		proof.aliases.length < 1 ||
		proof.aliases.length > 2 ||
		new Set(proof.aliases).size !== proof.aliases.length ||
		proof.aliases.some(
			(name) =>
				basename(name) !== name ||
				!name.startsWith(`${basename(canonical)}.`) ||
				!/^([a-f0-9-]{36})\.(pending|reaped)$/.test(
					name.slice(basename(canonical).length + 1),
				),
		)
	)
		throw new Error('Invalid retired-lock proof.');
	const archive = await info(backup);
	if (archive && (!archive.isFile() || archive.nlink !== 1n || !archive.ino))
		throw new Error('Lock backup must be an ordinary single-link database.');
}

function backupKey(canonical: string, proof: RetiredLockProof): string {
	return digest(JSON.stringify([canonical, proof]));
}

function loadBackup(database: DatabaseSync, key: string, proof: RetiredLockProof) {
	const row = database.prepare('SELECT content FROM lock_groups WHERE id = ?').get(key);
	if (!row) return undefined;
	if (
		!(row.content instanceof Uint8Array) ||
		row.content.length !== proof.bytes ||
		digest(row.content) !== proof.sha256
	)
		throw new Error('Retired-lock backup differs from the preview.');
	return row.content;
}

/** Move only retired aliases under operator-controlled exclusion of all writers and reapers. */
export async function retireLockGroup(
	canonical: string,
	backup: string,
	proof: RetiredLockProof,
	assertOffline: () => Promise<void>,
): Promise<void> {
	await assertOffline();
	await checkPaths(canonical, backup, proof);
	const directory = dirname(canonical);
	const key = backupKey(canonical, proof);
	const store = new DatabaseSync(backup);
	try {
		store.exec(
			'PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS lock_groups (id TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT',
		);
		let saved = loadBackup(store, key, proof);
		for (const name of proof.aliases) {
			await assertOffline();
			const seen = await Promise.all(
				proof.aliases.map(async (alias) =>
					(await info(join(directory, alias))) ? alias : undefined,
				),
			);
			const remaining = seen.filter((alias) => alias !== undefined).sort();
			if (!remaining.includes(name)) {
				if (!saved) throw new Error('Retired lock disappeared before backup.');
				continue;
			}
			const current = (await proveRetiredLocks(canonical)).find(
				(group) =>
					sameRetiredLock(group, proof) &&
					group.aliases.join('\0') === remaining.join('\0'),
			);
			if (!current) throw new Error('Retired lock changed or is still reachable.');
			if (!saved) {
				if (remaining.length !== proof.aliases.length)
					throw new Error('Retired alias disappeared before backup.');
				const content = await readFile(join(directory, name));
				if (content.length !== proof.bytes || digest(content) !== proof.sha256)
					throw new Error('Retired lock changed after verification.');
				store
					.prepare('INSERT INTO lock_groups (id, content) VALUES (?, ?)')
					.run(key, content);
				saved = loadBackup(store, key, proof);
			}
			if (!saved) throw new Error('Retired lock backup was not committed.');
			await unlink(join(directory, name));
		}
	} finally {
		store.close();
	}
}

/** Re-create a retired alias set with its original bytes and hard-link topology. */
export async function restoreLockGroup(
	canonical: string,
	backup: string,
	proof: RetiredLockProof,
	assertOffline: () => Promise<void>,
): Promise<void> {
	await assertOffline();
	await checkPaths(canonical, backup, proof);
	const canonicalInfo = await info(canonical);
	const canonicalIdentity = canonicalInfo
		? [canonicalInfo.dev, canonicalInfo.ino, canonicalInfo.birthtimeNs].join(':')
		: null;
	if (canonicalIdentity !== proof.canonicalIdentity)
		throw new Error('Canonical lock changed since preview.');
	const store = new DatabaseSync(backup, { readOnly: true });
	let content: Uint8Array | undefined;
	try {
		content = loadBackup(store, backupKey(canonical, proof), proof);
	} finally {
		store.close();
	}
	if (!content) throw new Error('No retired-lock backup for this preview.');
	const directory = dirname(canonical);
	const paths = proof.aliases.map((name) => join(directory, name));
	const entries = await Promise.all(
		paths.map(async (path) => ({ path, current: await info(path) })),
	);
	const present = entries.filter(({ current }) => current !== undefined);
	const existing = present[0];
	if (existing) {
		const currentCanonical = await info(canonical);
		if (
			!existing.current?.ino ||
			(currentCanonical?.dev === existing.current.dev &&
				currentCanonical.ino === existing.current.ino)
		)
			throw new Error('Retired aliases cannot share the canonical lock.');
		for (const { path, current } of present)
			if (
				!current?.isFile() ||
				current.dev !== existing.current.dev ||
				current.ino !== existing.current.ino ||
				current.nlink !== BigInt(present.length) ||
				digest(await readFile(path)) !== proof.sha256
			)
				throw new Error('Restore conflicts with an existing lock alias.');
	}
	const staged = existing ? undefined : join(directory, `retired-lock-${randomUUID()}.restore`);
	try {
		if (staged) await writeFile(staged, content, { flag: 'wx', mode: 0o600 });
		const source = existing?.path ?? staged;
		if (!source) throw new Error('No verified retired-lock restore source.');
		for (const { path, current } of entries) {
			if (current) continue;
			await assertOffline();
			await link(source, path);
		}
	} finally {
		if (staged)
			await unlink(staged).catch((error: unknown) => {
				if (!missing(error)) throw error;
			});
	}
	if (
		!(await proveRetiredLocks(canonical)).some(
			(group) =>
				group.aliases.join('\0') === [...proof.aliases].sort().join('\0') &&
				group.sha256 === proof.sha256 &&
				group.canonicalIdentity === proof.canonicalIdentity,
		)
	)
		throw new Error('Restored lock aliases did not match the preview.');
}
