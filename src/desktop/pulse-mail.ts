import { open, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { PulseMail } from './pulse-types.ts';

import { folderNames } from '../folder-names.ts';
import { missing } from '../mail-files.ts';
import { OUTSIDE_HEADER, WATCHDOG_MAIL } from '../mailbox.ts';
import { type RosterInbox, rosterInboxes } from './mail-count.ts';
import { PULSE_LINK_MS } from './pulse-times.ts';

/** The sender, the recipient, the kind and the time stand in a mail's first lines. */
const HEAD_BYTES = 512;
/** What teammates write themselves; Summon sends confirmations and receipts in their name. */
const WRITTEN = ['request', 'reply'];
/** Pulse reads every two seconds, so a longer pause means that it was closed or hidden. */
const PAUSE_MS = 10_000;

/** Mail one teammate wrote to another, or nothing: mail to oneself, or mail a program wrote. */
function mailOf(id: string, head: string): PulseMail | undefined {
	const [header = '', text = ''] = head.split('\n\n', 2);
	const lines = header.split('\n');
	const field = (name: string): string =>
		lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? '';
	const [from, to, at] = [field('From'), field('To'), Date.parse(field('Sent'))];
	if (!from || !to || from === to || Number.isNaN(at)) return;
	if (!WRITTEN.includes(field('Kind')) || field(OUTSIDE_HEADER)) return;
	if (text.startsWith(WATCHDOG_MAIL)) return;
	return { id, at, from, to };
}

async function readMail(path: string, since: number): Promise<PulseMail | undefined> {
	if ((await stat(path)).mtimeMs < since) return;
	const file = await open(path, 'r');
	try {
		const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
		return mailOf(basename(path, '.md'), buffer.toString('utf8', 0, bytesRead));
	} finally {
		await file.close();
	}
}

/** A mail that is handled moves from the inbox to the archive, and never back. */
async function readMoving(
	mailbox: string,
	folders: readonly string[],
	name: string,
	since: number,
): Promise<PulseMail | undefined> {
	for (const folder of folders) {
		try {
			return await readMail(join(mailbox, folder, name), since);
		} catch (error: unknown) {
			if (!missing(error)) throw error;
		}
	}
	return;
}

/**
 * The last hour's mail between teammates. New mail is found in the inbox listings the roster takes
 * anyway, so an open Pulse lists no folder of its own. Only when Pulse opens are the archives gone
 * through as well, for mail already handled, and that runs beside the picture: on 27 December 2026
 * the dates of 52,000 mails took 1.4 seconds. Each name is looked at once, a mail older than an hour
 * is never opened, and one that can't be read is tried again when its inbox changes.
 */
export function mailReader(
	inboxes: () => RosterInbox[] = rosterInboxes,
): (now: number) => Promise<PulseMail[]> {
	const seen = new Map<string, Set<string>>();
	const listed = new Map<string, readonly string[]>();
	let mails: PulseMail[] = [];
	let lastRead = Number.NEGATIVE_INFINITY;
	let catchingUp = false;
	let failure: { error: unknown } | undefined;

	const take = async (
		mailbox: string,
		folders: readonly string[],
		names: readonly string[],
		since: number,
	): Promise<void> => {
		const known = seen.get(mailbox) ?? new Set<string>();
		seen.set(mailbox, known);
		const fresh = names.filter((name) => name.endsWith('.md') && !known.has(name));
		const next = fresh.values();
		let unread: { error: unknown } | undefined;
		const worker = async (): Promise<void> => {
			for (const name of next) {
				try {
					const mail = await readMoving(mailbox, folders, name, since);
					known.add(name);
					if (mail) mails.push(mail);
				} catch (error: unknown) {
					unread ??= { error };
				}
			}
		};
		await Promise.all([worker(), worker()]);
		if (unread) throw unread.error;
	};
	const takeInboxes = async (since: number): Promise<void> => {
		for (const { mailbox, names } of inboxes()) {
			if (listed.get(mailbox) === names) continue;
			listed.set(mailbox, names);
			await take(mailbox, ['inbox', 'archive'], names, since);
		}
	};
	const catchUp = async (since: number): Promise<void> => {
		await takeInboxes(since);
		for (const { mailbox } of inboxes())
			await take(mailbox, ['archive'], await folderNames(join(mailbox, 'archive')), since);
	};

	return async (now) => {
		const since = now - PULSE_LINK_MS;
		const opened = now - lastRead > PAUSE_MS;
		lastRead = now;
		if (opened && !catchingUp) {
			catchingUp = true;
			void catchUp(since)
				.catch((error: unknown) => {
					failure = { error };
				})
				.finally(() => {
					catchingUp = false;
				});
		} else if (!catchingUp) await takeInboxes(since);
		if (failure) {
			const { error } = failure;
			failure = undefined;
			throw error;
		}
		mails = mails.filter(({ at }) => at >= since).sort((a, b) => a.at - b.at);
		return [...mails];
	};
}
