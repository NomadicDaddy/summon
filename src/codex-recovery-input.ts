import { join } from 'node:path';
import { z } from 'zod';

import type { WakeTarget } from './wake-part.ts';

import { atomicWrite, optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { retainedFileNames } from './retained-files.ts';
import { inspectWakeOutcome } from './wake-delivery-store.ts';
import { wakeTargetRead } from './wake-read-proof.ts';

const outcomeName = /^([a-f0-9]{64})\.json$/u;
const potentiallySubmitted = new Set(['attempted', 'uncertain', 'provider-submitted']);
const predecessorPath = (name: string, nonce: string) =>
	join(runtimePath(name), `${z.uuid().parse(nonce)}.codex-recovery-from`);

export async function retainCodexPredecessor(name: string, nonce: string, fromNonce: string) {
	await atomicWrite(predecessorPath(name, nonce), z.uuid().parse(fromNonce));
}

async function predecessors(name: string, firstNonce: string, expiresAt: number) {
	const result = new Set<string>();
	let nonce: string | undefined = firstNonce;
	while (nonce) {
		if (result.has(nonce) || Date.now() >= expiresAt)
			throw new Error('Could not settle the Codex recovery launch chain.');
		result.add(nonce);
		nonce = await optionalText(predecessorPath(name, nonce));
	}
	return result;
}

/**
 * Submission evidence is launch-local. A resumed thread keeps the old targets pending
 * until their actual read markers settle them, including older submissions behind the tip.
 */
export async function codexPredecessorInput(name: string, nonce: string, expiresAt: number) {
	const chain = await predecessors(name, nonce, expiresAt);
	const directory = join(runtimePath(name), 'wake-deliveries');
	const listed = async () =>
		(await retainedFileNames(directory)).flatMap((file) => {
			const id = outcomeName.exec(file)?.[1];
			return id ? [id] : [];
		});
	const ids = await listed();
	let relisted: Set<string> | undefined;
	const targets: WakeTarget[] = [];
	for (let offset = 0; offset < ids.length; offset += 16) {
		if (Date.now() >= expiresAt) throw new Error('Codex recovery evidence window expired.');
		const batch = await Promise.all(
			ids.slice(offset, offset + 16).map((id) => inspectWakeOutcome(name, id)),
		);
		for (const [index, record] of batch.entries()) {
			if (!record) {
				// Retention deletes only finished records whose targets are all read.
				relisted ??= new Set(await listed());
				if (!relisted.has(ids[offset + index] ?? '')) continue;
				throw new Error('Codex recovery input evidence disappeared.');
			}
			if (!chain.has(record.nonce) || !potentiallySubmitted.has(record.state)) continue;
			for (const target of record.targets) {
				if (target.source !== 'readiness') targets.push(target);
			}
		}
	}
	let pending = targets;
	const covered = async () => {
		const stillUnread: WakeTarget[] = [];
		for (const target of pending) {
			if (!(await wakeTargetRead(name, nonce, target))) stillUnread.push(target);
		}
		pending = stillUnread;
		return pending.length === 0;
	};
	return Object.assign(covered, {
		describe: () =>
			pending
				.slice(0, 8)
				.map((target) =>
					target.ids.length
						? `${target.source} (${target.ids.length} items)`
						: `${target.source} through ${target.through}`,
				)
				.join(', '),
	});
}
