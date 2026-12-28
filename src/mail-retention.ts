import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { MailNeeds } from './mail-needs.ts';
import type { MailReferences } from './retention-references.ts';

import { locked, missing, optionalText } from './mail-files.ts';
import { messageFile } from './mail-needs.ts';
import { header, statePath } from './mail-read-index.ts';
import { mailFingerprints } from './mail-replay.ts';
import { dropSettledSentRecord } from './mail-sent-status.ts';
import { mailboxPath } from './mailbox.ts';
import { ageOf, entryAt, plainFile, plainNames } from './retention-files.ts';
import { LEFTOVER, type RetentionTally, UNCHECKED, UNDELETED } from './retention-tally.ts';
import {
	appendRetiredMail,
	pruneRetiredMail,
	retiredMail,
	type RetiredMail,
} from './retired-mail.ts';

const LIST_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const PROTECTED = 'protected';
const MARKERS = ['read', 'confirmed', 'offset'];

export interface MailRetentionOptions {
	now: number;
	apply: boolean;
	references: MailReferences;
	needs: MailNeeds;
	protectedIds: ReadonlySet<string>;
	/** Filled with every listed message in this archive: true when the list is why it stays. */
	listed: Map<string, boolean>;
	/** Messages named by wake records that are staying. */
	wakeMail: ReadonlySet<string>;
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
	const { now, apply, references, needs, protectedIds, listed, wakeMail } = options;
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
		for (const name of names) noteListed(name.slice(0, -3), 'damaged list');
		return;
	}
	const refresh = async (): Promise<void> => {
		await references.refresh();
		await needs.refresh();
	};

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
		if (protectedIds.has(id)) return PROTECTED;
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
			await clearRecords(entry).catch(() => {
				tally.keep(LEFTOVER);
			});
			return undefined;
		});

	if (apply) {
		await finishEarlierRun();
		// That, another seat's clean-up or this seat's wake records may have taken minutes.
		await refresh();
	}
	for (const name of names) {
		const id = name.slice(0, -3);
		let reason = await keepReason(id).catch(() => UNCHECKED);
		// A header that can't be read can't be listed, so the message can't go.
		reason ??= await header(owner, id, true).then(
			() => undefined,
			() => 'unreadable',
		);
		if (!reason && apply)
			reason = (await tally.allowed()) ? await remove(id).catch(() => UNDELETED) : 'stopped';
		if (reason) {
			tally.keep(reason);
			noteListed(id, reason);
			continue;
		}
		tally.remove();
		if (apply && (await tally.breathe())) {
			await refresh();
		}
	}
	if (apply && (await tally.allowed()))
		await pruneRetiredMail(
			root,
			({ at, id }) => now - Date.parse(at) <= LIST_AGE_MS || references.names(id),
		);

	function noteListed(id: string, reason: string): void {
		if (protectedIds.has(id)) listed.set(id, reason === PROTECTED || listed.get(id) === true);
	}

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
			const left =
				records.has(`${entry.id}.json`) ||
				MARKERS.some((state) => markers.has(`${entry.id}.${state}`));
			if (!left) continue;
			if (!(await tally.allowed())) return;
			await exclusively(entry.id, () => clearRecords(entry)).catch(() => {
				tally.keep(LEFTOVER);
			});
			await tally.breathe();
		}
	}
}
