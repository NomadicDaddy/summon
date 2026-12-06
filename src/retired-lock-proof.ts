import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { missing } from './mail-files.ts';
import { parseOwner, processAlive } from './process-owner.ts';

const lockAlias =
	/^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.(pending|reaped)$/i;
const ownerLimit = 4096;

interface LockAlias {
	name: string;
	identity: string;
	links: bigint;
	nonce: string;
	kind: 'pending' | 'reaped';
}

export interface RetiredLockProof {
	aliases: string[];
	canonicalIdentity: string | null;
	identity: string;
	owner: { pid: number; nonce: string };
	sha256: string;
	bytes: number;
}

export function sameRetiredLock(left: RetiredLockProof, right: RetiredLockProof): boolean {
	return (
		left.identity === right.identity &&
		left.canonicalIdentity === right.canonicalIdentity &&
		left.sha256 === right.sha256 &&
		left.bytes === right.bytes &&
		left.owner.pid === right.owner.pid &&
		left.owner.nonce === right.owner.nonce
	);
}

async function lockInfo(path: string) {
	return lstat(path, { bigint: true }).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
}

function identity(info: NonNullable<Awaited<ReturnType<typeof lockInfo>>>): string {
	return [info.dev, info.ino, info.birthtimeNs].join(':');
}

async function readOwner(path: string, alias: LockAlias) {
	const handle = await open(path, 'r');
	try {
		const before = await handle.stat({ bigint: true });
		if (identity(before) !== alias.identity || before.nlink !== alias.links) return undefined;
		const buffer = Buffer.alloc(ownerLimit + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const after = await handle.stat({ bigint: true });
		if (
			bytesRead > ownerLimit ||
			BigInt(bytesRead) !== before.size ||
			before.mtimeNs !== after.mtimeNs ||
			before.size !== after.size ||
			before.nlink !== after.nlink
		)
			return undefined;
		const owner = parseOwner(buffer.toString('utf8', 0, bytesRead));
		if (!owner || processAlive(owner.pid) || (owner.childPid && processAlive(owner.childPid)))
			return undefined;
		return {
			owner,
			sha256: createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex'),
			bytes: bytesRead,
		};
	} finally {
		await handle.close();
	}
}

/**
 * Produces a physical proof only. The caller must separately establish that no writer or
 * reaper can still use the canonical lock or its retired aliases for the duration of apply.
 */
export async function proveRetiredLocks(canonical: string): Promise<RetiredLockProof[]> {
	const directory = dirname(canonical);
	const prefix = `${basename(canonical)}.`;
	const current = await lockInfo(canonical);
	if (current && (!current.isFile() || !current.ino)) return [];
	const groups = new Map<string, LockAlias[]>();
	for (const name of await readdir(directory)) {
		if (!name.startsWith(prefix)) continue;
		const match = lockAlias.exec(name.slice(prefix.length));
		const nonce = match?.[1];
		const kind = match?.[2];
		if (!nonce || (kind !== 'pending' && kind !== 'reaped')) continue;
		const info = await lockInfo(join(directory, name));
		if (!info?.isFile() || !info.ino) continue;
		const key = identity(info);
		if (current && identity(current) === key) continue;
		const alias: LockAlias = { name, identity: key, links: info.nlink, nonce, kind };
		const existing = groups.get(key);
		if (existing) existing.push(alias);
		else groups.set(key, [alias]);
	}
	const proven: RetiredLockProof[] = [];
	for (const [key, group] of groups) {
		const [first] = group;
		if (
			!first ||
			group.length > 2 ||
			group.some(({ links }) => links !== BigInt(group.length)) ||
			new Set(group.map(({ kind }) => kind)).size !== group.length
		)
			continue;
		const observed = await readOwner(join(directory, first.name), first).catch(
			(error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			},
		);
		if (
			!observed ||
			group.some(({ kind, nonce }) => kind === 'reaped' && nonce !== observed.owner.nonce)
		)
			continue;
		const paths = group.map(({ name }) => name).sort();
		const aliases = await Promise.all(paths.map((name) => lockInfo(join(directory, name))));
		if (
			aliases.some(
				(info) =>
					!info?.isFile() ||
					identity(info) !== key ||
					info.nlink !== BigInt(group.length),
			)
		)
			continue;
		proven.push({
			aliases: paths,
			canonicalIdentity: current ? identity(current) : null,
			identity: key,
			...observed,
		});
	}
	const end = await lockInfo(canonical);
	if ((current && identity(current)) !== (end && identity(end))) return [];
	return proven;
}
