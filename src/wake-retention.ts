import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { WakeOutcome } from './wake-delivery-store.ts';

import { locked, optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { retainedWatchdogOutcomes } from './response-watchdog-store.ts';
import { retainedFileNames, retainedText } from './retained-files.ts';
import { ageOf, entryAt, folderStamp, plainFile, plainNames } from './retention-files.ts';
import { type RetentionTally, UNCHECKED, UNDELETED } from './retention-tally.ts';
import { unresolvedWakeIndex } from './wake-delivery-index.ts';
import { inspectWakeOutcome, outcomePath } from './wake-delivery-store.ts';
import { wakeTargetRead } from './wake-read-proof.ts';

const outcomeFile = /^([a-f0-9]{64})\.json$/;
const hash = /[a-f0-9]{64}/g;
const finished = new Set<WakeOutcome['state']>(['acknowledged', 'provider-submitted']);

/** Every record that a pointer, the unresolved index or the watchdog still names. */
function pinnedOutcomes(owner: string): () => Promise<Set<string>> {
	const runtime = runtimePath(owner);
	let stamp: string | undefined;
	let pins = new Set<string>();
	return async () => {
		// All three live in this folder and are replaced whole, so an unchanged folder needs no read.
		const current = await folderStamp(runtime);
		if (current === stamp) return pins;
		const found = new Set<string>();
		for (const name of await plainNames(runtime)) {
			if (!name.endsWith('wake-delivery')) continue;
			const id = await optionalText(join(runtime, name));
			if (id) found.add(id);
		}
		for (const { id } of await unresolvedWakeIndex(owner)) found.add(id);
		for (const id of await retainedWatchdogOutcomes(owner)) found.add(id);
		stamp = current;
		pins = found;
		return pins;
	};
}

async function keepReason(outcome: WakeOutcome, now: number): Promise<string | undefined> {
	const path = outcomePath(outcome.owner, outcome.id);
	const info = await entryAt(path);
	if (!info) return 'changed';
	if (!plainFile(info)) return 'unusual file';
	if (!finished.has(outcome.state)) return 'not finished';
	const age = ageOf([info.mtimeMs, Date.parse(outcome.updatedAt)], now);
	if (age !== 'old') return age === 'recent' ? 'recent' : 'time unknown';
	for (const target of outcome.targets)
		if (!(await wakeTargetRead(outcome.owner, outcome.nonce, target))) return 'not fully read';
	return undefined;
}

/** A record is judged after every one that names it, so a namer that stays can still keep it. */
function namersFirst(outcomes: WakeOutcome[]): WakeOutcome[] {
	const namers = new Map<string, WakeOutcome[]>();
	for (const outcome of outcomes)
		if (outcome.submittedBy)
			namers.set(outcome.submittedBy, [...(namers.get(outcome.submittedBy) ?? []), outcome]);
	const ordered = new Set<WakeOutcome>();
	const visiting = new Set<WakeOutcome>();
	const visit = (outcome: WakeOutcome): void => {
		if (visiting.has(outcome)) return;
		visiting.add(outcome);
		for (const namer of namers.get(outcome.id) ?? []) visit(namer);
		ordered.add(outcome);
	};
	for (const outcome of outcomes) visit(outcome);
	return [...ordered];
}

/**
 * Delete one seat's finished wake records and return the mail IDs that every kept record names.
 * Those messages and their read markers must stay, because a kept record still checks them.
 */
export async function retainWakeRecords(
	owner: string,
	tally: RetentionTally,
	{ now, apply }: { now: number; apply: boolean },
): Promise<Set<string>> {
	const directory = join(runtimePath(owner), 'wake-deliveries');
	const files = new Set(await plainNames(directory));
	const pinned = pinnedOutcomes(owner);
	const pins = new Set(await pinned());
	const ids = (await retainedFileNames(directory)).flatMap(
		(name) => outcomeFile.exec(name)?.[1] ?? [],
	);
	const mail = new Set<string>();
	const keep = (outcome: WakeOutcome, reason: string): void => {
		tally.keep(reason);
		if (outcome.submittedBy) pins.add(outcome.submittedBy);
		for (const target of outcome.targets)
			if (target.source === 'mail') for (const id of target.ids) mail.add(id);
	};
	const candidates: WakeOutcome[] = [];
	for (const id of ids) {
		const outcome = await inspectWakeOutcome(owner, id).catch(() => undefined);
		if (!outcome) {
			// It may name other records or messages, so everything it mentions stays.
			const raw = (await retainedText(outcomePath(owner, id))) ?? '';
			for (const [named] of raw.matchAll(hash)) pins.add(named);
			for (const [named] of raw.matchAll(/[a-f0-9-]{36}/g)) mail.add(named);
			tally.keep('unreadable');
			continue;
		}
		let reason: string | undefined;
		if (!files.has(`${id}.json`)) reason = 'packed';
		else if (files.has(`${id}.failure.json`)) reason = 'failure record';
		else reason = await keepReason(outcome, now).catch(() => UNCHECKED);
		if (reason) keep(outcome, reason);
		else candidates.push(outcome);
	}
	for (const outcome of namersFirst(candidates)) {
		if (pins.has(outcome.id)) keep(outcome, 'still referenced');
		else if (!apply) tally.remove();
		else if (!(await tally.allowed())) keep(outcome, 'stopped');
		else {
			const reason = await deleteOutcome(outcome, now, pinned).catch(() => UNDELETED);
			if (reason) keep(outcome, reason);
			else tally.remove();
			await tally.breathe();
		}
	}
	return mail;
}

/** Check once more under the lock every writer of this record takes, then delete it. */
async function deleteOutcome(
	outcome: WakeOutcome,
	now: number,
	pinned: () => Promise<Set<string>>,
): Promise<string | undefined> {
	const { owner, id } = outcome;
	const path = outcomePath(owner, id);
	return locked(`${path}.lock`, async () => {
		const current = await inspectWakeOutcome(owner, id).catch(() => undefined);
		if (!current || JSON.stringify(current) !== JSON.stringify(outcome)) return 'changed';
		if ((await pinned()).has(id)) return 'still referenced';
		if (await entryAt(path.replace(/\.json$/, '.failure.json'))) return 'failure record';
		const reason = await keepReason(current, now);
		if (reason) return reason;
		await unlink(path);
		return undefined;
	});
}
