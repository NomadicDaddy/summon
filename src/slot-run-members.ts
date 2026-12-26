import { appendFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';

import { optionalText } from './mail-files.ts';
import { identityKey, processIdentity, type ProcessIdentity } from './slot-exit-proof.ts';
import { storageRoot } from './storage-root.ts';

const membersPath = (leaseId: string): string =>
	join(storageRoot(), 'runtime', 'slot-runs', `${z.uuid().parse(leaseId)}.jsonl`);

/**
 * The programs of a slot run, one line for each report, on disk at once. A full test run reports
 * about 11 times a second. Rewriting the shared slot list each time changed the runtime folder, and
 * Windows told every receiver of the Team Window about it. A line added here changes no folder.
 */
export async function appendRunMembers(
	leaseId: string,
	members: readonly ProcessIdentity[],
): Promise<void> {
	const path = membersPath(leaseId);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await appendFile(path, `${JSON.stringify(members)}\n`, { mode: 0o600 });
}

/**
 * Every program recorded for the run. A last line cut off by a crash throws, because it may have
 * named one more; `cutOff` leaves it out, for a run whose end is proven in another way.
 */
export async function readRunMembers(leaseId: string, cutOff = false): Promise<ProcessIdentity[]> {
	const text = (await optionalText(membersPath(leaseId))) ?? '';
	const complete = text.slice(0, text.lastIndexOf('\n') + 1);
	if (text !== complete && !cutOff) throw new Error('The slot run record ends in half a line.');
	const members = new Map<string, ProcessIdentity>();
	for (const line of complete.split('\n').filter(Boolean))
		for (const member of z.array(processIdentity).parse(JSON.parse(line)))
			members.set(identityKey(member), member);
	return [...members.values()];
}

/** Only after the settlement, which keeps what matters of it, is written. */
export async function removeRunMembers(leaseId: string): Promise<void> {
	await rm(membersPath(leaseId), { force: true });
}
