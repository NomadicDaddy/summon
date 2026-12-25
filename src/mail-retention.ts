import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { MailReferences } from './retention-references.ts';
import type { RetentionTally } from './retention-tally.ts';

import { locked, missing, optionalText } from './mail-files.ts';
import { header, statePath } from './mail-read-index.ts';
import { mailFingerprints } from './mail-replay.ts';
import { dropSettledSentRecord } from './mail-sent-status.ts';
import { mailboxPath } from './mailbox.ts';
import { packedFile } from './retained-files.ts';
import { ageOf, entryAt, folderStamp, plainFile, plainNames } from './retention-files.ts';
import {
	appendRetiredMail,
	pruneRetiredMail,
	retiredMail,
	type RetiredMail,
} from './retired-mail.ts';

const messageFile = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.md$/;
const uuid = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g;
const LIST_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MARKERS = ['read', 'confirmed', 'offset'];
const HEADER_BYTES = 2048;

export interface MailRetentionOptions {
	now: number;
	apply: boolean;
	references: MailReferences;
	protectedIds: ReadonlySet<string>;
	/** Messages named by wake records that are staying. */
	wakeMail: ReadonlySet<string>;
}

/** The message this one answers, read from its headers without loading the rest. */
async function answers(path: string): Promise<string | undefined> {
	const file = await open(path, 'r').catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	let start: Uint8Array | undefined;
	if (file)
		try {
			const read = await file.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0);
			start = read.buffer.subarray(0, read.bytesRead);
		} finally {
			await file.close();
		}
	else start = (await packedFile(path, 0, HEADER_BYTES))?.bytes;
	const [headers] = Buffer.from(start ?? [])
		.toString('utf8')
		.split('\n\n', 1);
	return /^In-Reply-To: ([a-f0-9-]{36})$/m.exec(headers ?? '')?.[1];
}

/** Messages this mailbox still needs: everything a hold names, and every reply chain in the inbox. */
function mailboxNeeds(root: string) {
	const held = new Set<string>();
	const context = new Set<string>();
	const seenInbox = new Set<string>();
	let holdsStamp = '';

	const follow = async (first: string | undefined): Promise<void> => {
		let id = first;
		while (id && !context.has(id)) {
			context.add(id);
			id =
				(await answers(join(root, 'archive', `${id}.md`))) ??
				(await answers(join(root, 'inbox', `${id}.md`)));
		}
	};
	const refreshHolds = async (): Promise<void> => {
		const folder = join(root, 'holds');
		const stamp = await folderStamp(folder);
		if (stamp === holdsStamp) return;
		for (const name of (await plainNames(folder)).filter((file) => file.endsWith('.json'))) {
			const text = (await optionalText(join(folder, name))) ?? '';
			for (const [id] of text.matchAll(uuid)) {
				held.add(id);
				await follow(id);
			}
		}
		holdsStamp = stamp;
	};
	const refresh = async (): Promise<void> => {
		await refreshHolds();
		for (const name of await plainNames(join(root, 'inbox'))) {
			if (seenInbox.has(name) || !messageFile.test(name)) continue;
			seenInbox.add(name);
			await follow(await answers(join(root, 'inbox', name)));
		}
	};
	return { held, context, refresh, refreshHolds };
}

/**
 * Delete one seat's handled mail that is older than the limit, with its delivery records. Handled
 * means archived with a valid read marker. This never marks mail read and never archives any.
 */
export async function retainMail(
	owner: string,
	tally: RetentionTally,
	options: MailRetentionOptions,
): Promise<void> {
	const { now, apply, references, protectedIds, wakeMail } = options;
	const root = mailboxPath(owner);
	const names = (await plainNames(join(root, 'archive'))).filter((name) =>
		messageFile.test(name),
	);
	const inbox = (await plainNames(join(root, 'inbox'))).filter((name) => messageFile.test(name));
	for (const folder of ['delivery', 'delivery/pending-read', 'sent-status', 'acks'])
		await plainNames(join(root, folder));
	tally.keep('not handled', inbox.length);
	const retired = await retiredMail(root);
	if (!retired) {
		tally.keep('damaged list', names.length);
		return;
	}
	const needs = mailboxNeeds(root);
	await needs.refresh();

	const keepReason = async (id: string): Promise<string | undefined> => {
		const info = await entryAt(join(root, 'archive', `${id}.md`));
		if (!info) return 'changed';
		if (!plainFile(info)) return 'unusual file';
		// Archiving moves the change time, so the later of the two is when it was handled.
		const age = ageOf([info.mtimeMs, info.ctimeMs], now);
		if (age !== 'old') return age === 'recent' ? 'recent' : 'time unknown';
		if (await entryAt(join(root, 'inbox', `${id}.md`))) return 'not handled';
		const read = await optionalText(statePath(owner, id, 'read'));
		if (!read || !Number.isFinite(Date.parse(read))) return 'no read marker';
		if (await entryAt(join(root, 'delivery', 'pending-read', `${id}.json`)))
			return 'read status pending';
		if (protectedIds.has(id)) return 'protected';
		if (needs.held.has(id)) return 'hold';
		if (needs.context.has(id)) return 'reply chain';
		if (wakeMail.has(id)) return 'wake record';
		if (references.names(id)) return 'still referenced';
		return undefined;
	};

	/** Everything that goes after the message itself. Safe to repeat after a stop. */
	const clearRecords = async (entry: Pick<RetiredMail, 'from' | 'id'>): Promise<void> => {
		if (await entryAt(join(root, 'delivery', 'pending-read', `${entry.id}.json`))) return;
		for (const state of MARKERS)
			await unlink(statePath(owner, entry.id, state)).catch((error: unknown) => {
				if (!missing(error)) throw error;
			});
		await dropSettledSentRecord(entry.from, entry.id, owner);
	};

	/** The same two locks, in the same order, that holding, archiving and fixed-ID sends take. */
	const exclusively = <T>(id: string, operation: () => Promise<T>): Promise<T> =>
		locked(statePath(owner, id, 'handling.lock'), () =>
			locked(join(root, 'acks', `${id}.lock`), operation),
		);

	const remove = (id: string): Promise<string | undefined> =>
		exclusively(id, async () => {
			await needs.refreshHolds();
			const reason = await keepReason(id);
			if (reason) return reason;
			const path = join(root, 'archive', `${id}.md`);
			const { from } = await header(owner, id, true);
			const entry: RetiredMail = {
				id,
				at: new Date(now).toISOString(),
				from,
				...mailFingerprints(await readFile(path, 'utf8')),
			};
			if (!retired.has(id)) {
				await appendRetiredMail(root, entry);
				retired.set(id, entry);
			}
			await unlink(path);
			await clearRecords(entry);
			return undefined;
		});

	if (apply) await finishEarlierRun();
	for (const name of names) {
		const id = name.slice(0, -3);
		let reason = await keepReason(id);
		// A header that can't be read can't be listed, so the message can't go.
		reason ??= await header(owner, id, true).then(
			() => undefined,
			() => 'unreadable',
		);
		if (!reason && apply) reason = tally.stopped() ? 'stopped' : await remove(id);
		if (reason) {
			tally.keep(reason);
			continue;
		}
		tally.remove();
		if (apply && (await tally.breathe())) {
			await references.refresh();
			await needs.refresh();
		}
	}
	if (apply && !tally.stopped())
		await pruneRetiredMail(
			root,
			({ at, id }) => now - Date.parse(at) <= LIST_AGE_MS || references.names(id),
		);

	/** Finish messages whose file went before a stop. One still present is judged afresh above. */
	async function finishEarlierRun(): Promise<void> {
		const present = new Set([...names, ...inbox]);
		const markers = new Set(await plainNames(join(root, 'delivery')));
		const sent = new Map<string, Set<string>>();
		for (const entry of retired?.values() ?? []) {
			if (present.has(`${entry.id}.md`)) continue;
			let records = sent.get(entry.from);
			if (!records) {
				records = new Set(await plainNames(join(mailboxPath(entry.from), 'sent-status')));
				sent.set(entry.from, records);
			}
			if (
				records.has(`${entry.id}.json`) ||
				MARKERS.some((state) => markers.has(`${entry.id}.${state}`))
			)
				await exclusively(entry.id, () => clearRecords(entry));
		}
	}
}
