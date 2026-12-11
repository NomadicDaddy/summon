import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { CompactionEntry } from './store-compaction-plan.ts';
import type { WakeOutcome } from './wake-delivery-store.ts';

import { missing, optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { retainedWatchdogOutcomes } from './response-watchdog-store.ts';
import { retainedFileNames } from './retained-files.ts';
import { unresolvedWakeIndex } from './wake-delivery-index.ts';
import { inspectWakeOutcome } from './wake-delivery-store.ts';
import { wakeTargetRead } from './wake-read-proof.ts';

const outcomeFile = /^([a-f0-9]{64})\.json$/;
const hex = /^[a-f0-9]{64}$/;

/** Build semantic retention evidence for one owned runtime in an excluded copied-store session. */
export async function wakeCompactionInputs(owner: string, writerQuiescent: boolean) {
	ownMailbox(owner);
	const runtime = runtimePath(owner);
	const directory = join(runtime, 'wake-deliveries');
	const inventory = createHash('sha256');
	const pinned = new Map<string, Set<string>>();
	function pin(id: string, reason: string) {
		const reasons = pinned.get(id);
		if (reasons) reasons.add(reason);
		else pinned.set(id, new Set([reason]));
	}
	const files = (
		await readdir(runtime).catch((error: unknown) => {
			if (missing(error)) return [];
			throw error;
		})
	).sort();
	let complete = true;
	for (const file of files.filter((name) => /\.(?:room-)?wake-delivery$/.test(name))) {
		const value = await optionalText(join(runtime, file));
		inventory.update(JSON.stringify([file, value]));
		if (!value || !hex.test(value)) complete = false;
		else
			pin(
				value,
				file.endsWith('.room-wake-delivery') ? 'room-submission-pointer' : 'launch-pointer',
			);
	}
	try {
		for (const entry of await unresolvedWakeIndex(owner)) pin(entry.id, 'unresolved-index');
		for (const id of await retainedWatchdogOutcomes(owner)) pin(id, 'watchdog');
	} catch {
		complete = false;
	}
	const outcomes = new Map<string, WakeOutcome | undefined>();
	const names = (await retainedFileNames(directory)).sort();
	const knownFiles = new Set(names);
	for (const name of names) {
		const id = outcomeFile.exec(name)?.[1];
		if (!id) continue;
		const outcome = await inspectWakeOutcome(owner, id).catch(() => undefined);
		outcomes.set(name, outcome);
		if (!outcome) complete = false;
		else if (outcome.submittedBy) pin(outcome.submittedBy, 'submitted-by');
	}
	const ids = new Set([...outcomes.values()].flatMap((outcome) => (outcome ? [outcome.id] : [])));
	for (const id of pinned.keys()) if (!ids.has(id)) complete = false;
	const evidence = [];
	for (const [name, outcome] of outcomes) {
		const settled =
			outcome?.state === 'acknowledged' || outcome?.state === 'provider-submitted';
		const covered =
			writerQuiescent &&
			settled &&
			complete &&
			(
				await Promise.all(
					outcome.targets.map((target) =>
						wakeTargetRead(owner, outcome.nonce, target).catch(() => false),
					),
				)
			).every(Boolean);
		evidence.push({ name, outcome, covered });
	}
	const pins = [...pinned].map(([id, reasons]) => [id, [...reasons]]);
	const generation = inventory
		.update(JSON.stringify([complete, writerQuiescent, pins, evidence, names]))
		.digest('hex');
	const entries: CompactionEntry[] = [];
	for (const { name, outcome, covered } of evidence) {
		const references = outcome ? [...(pinned.get(outcome.id) ?? [])] : ['invalid-outcome'];
		// Keep a record and its diagnostics together until a paired sidecar proof is available.
		if (outcome && knownFiles.has(`${outcome.id}.failure.json`))
			references.push('failure-sidecar');
		entries.push({
			directory,
			name,
			retention: {
				family: 'wake',
				path: join(directory, name),
				owner,
				identity: null,
				sha256: null,
				bytes: null,
				generationBefore: generation,
				generationAfter: generation,
				references,
				canonical: true,
				insideOwnerRoot: true,
				plainFile: true,
				singleLink: true,
				noOpenHandle: writerQuiescent,
				writerQuiescent,
				referenceGraphComplete: complete,
				resolved: covered,
				latest: references.includes('launch-pointer'),
				unresolvedIndexed: references.includes('unresolved-index'),
				retryPending:
					!outcome ||
					['attempted', 'not-sent', 'uncertain', 'suppressed'].includes(outcome.state),
				citationsComplete: complete,
			},
		});
	}
	return { entries, generation, complete: complete && writerQuiescent };
}
