import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { CompactionEntry } from './store-compaction-plan.ts';

import { ownHolds } from './mail-attention.ts';
import { missing } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { header } from './mail-read-index.ts';
import { hasSettledSentProjection } from './mail-sent-status.ts';
import { mailboxPath, pendingMessages } from './mailbox.ts';
import { retainedFileNames, retainedText } from './retained-files.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface MailReferenceInventory {
	fingerprint: string;
	complete: boolean;
	byId: ReadonlyMap<string, readonly string[]>;
}

/** Caller supplies the cross-owner references observed on the isolated team copy. */
export async function mailCompactionInputs(
	owner: string,
	references: MailReferenceInventory,
	writerQuiescent: boolean,
) {
	ownMailbox(owner);
	const root = mailboxPath(owner);
	const archive = join(root, 'archive');
	const delivery = join(root, 'delivery');
	const statuses = join(root, 'sent-status');
	const [archived, inbox, sent, markers] = await Promise.all([
		retainedFileNames(archive),
		pendingMessages(owner),
		retainedFileNames(statuses),
		retainedFileNames(delivery),
	]);
	const [holds, journals] = await Promise.all([
		ownHolds(owner),
		readdir(join(delivery, 'pending-read')).catch((error: unknown) => {
			if (missing(error)) return [];
			throw error;
		}),
	]);
	const held = new Set(holds.map((hold) => hold.messageId));
	const pending = new Set(inbox);
	const projected = new Set(journals);
	const inventory = createHash('sha256').update(
		JSON.stringify([
			references.fingerprint,
			[...references.byId].sort(([left], [right]) => left.localeCompare(right)),
			archived.sort(),
			inbox.sort(),
			sent.sort(),
			markers.sort(),
			holds,
			journals.sort(),
		]),
	);
	const covered = new Set<string>();
	const projectedToSender = new Set<string>();
	for (const name of archived) {
		if (!name.endsWith('.md')) continue;
		const id = name.slice(0, -3);
		if (!uuid.test(id) || pending.has(name) || held.has(id) || projected.has(`${id}.json`))
			continue;
		const mail = await header(owner, id, true).catch(() => undefined);
		const read = await retainedText(join(delivery, `${id}.read`));
		const confirmed = await retainedText(join(delivery, `${id}.confirmed`));
		inventory.update(JSON.stringify([id, mail?.kind, read, confirmed]));
		if (
			mail &&
			read &&
			Number.isFinite(Date.parse(read)) &&
			(confirmed === undefined || uuid.test(confirmed))
		) {
			covered.add(id);
			const tracked = mail.kind === 'request' || mail.kind === 'reply';
			const bookkeeping = ['confirmation', 'receipt', 'rest-ready', 'notice'].includes(
				mail.kind,
			);
			if (bookkeeping && mail.noticeStatus !== 'unverifiable') projectedToSender.add(id);
			else if (
				tracked &&
				(await hasSettledSentProjection(mail.from, id, owner).catch(() => false))
			)
				projectedToSender.add(id);
		}
		inventory.update(String(projectedToSender.has(id)));
	}
	const recorded = new Set<string>();
	for (const name of sent) {
		if (!name.endsWith('.json')) continue;
		const id = name.slice(0, -5);
		if (!uuid.test(id)) continue;
		const settled = await hasSettledSentProjection(owner, id).catch(() => false);
		inventory.update(JSON.stringify([id, settled]));
		if (settled) recorded.add(id);
	}
	const generation = inventory.digest('hex');
	const graphComplete = references.complete && /^[a-f0-9]{64}$/.test(references.fingerprint);
	const entries: CompactionEntry[] = [];
	for (const [directory, names] of [
		[archive, archived],
		[delivery, markers],
		[statuses, sent],
	] as const) {
		for (const name of names) {
			const split = name.lastIndexOf('.');
			const id = name.slice(0, split);
			const extension = name.slice(split + 1);
			if (
				!uuid.test(id) ||
				(directory === archive
					? extension !== 'md'
					: directory === delivery
						? !['read', 'confirmed'].includes(extension)
						: extension !== 'json')
			)
				continue;
			const resolved = directory === statuses ? recorded.has(id) : covered.has(id);
			const retainedReferences = [...(references.byId.get(id) ?? [])];
			if (held.has(id)) retainedReferences.push('hold');
			if (projected.has(`${id}.json`)) retainedReferences.push('pending-read');
			entries.push({
				directory,
				name,
				retention: {
					family: 'mail',
					path: join(directory, name),
					owner,
					identity: null,
					sha256: null,
					bytes: null,
					generationBefore: generation,
					generationAfter: generation,
					references: retainedReferences,
					canonical: true,
					insideOwnerRoot: true,
					plainFile: true,
					singleLink: true,
					noOpenHandle: writerQuiescent,
					writerQuiescent,
					referenceGraphComplete: graphComplete,
					archived: resolved,
					handlingProjected: resolved,
					senderStatusProjected:
						directory === statuses ? resolved : projectedToSender.has(id),
					linkedReferencesClosed: graphComplete,
					recoveryScanComplete: graphComplete,
				},
			});
		}
	}
	return { entries, generation, complete: graphComplete && writerQuiescent };
}
