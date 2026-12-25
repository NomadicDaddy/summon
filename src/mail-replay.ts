import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertCommunicationsOpen } from './communication-state.ts';
import { optionalText } from './mail-files.ts';
import { retainedText } from './retained-files.ts';
import { findRetiredMail } from './retired-mail.ts';

/** Retries regenerate only the transport timestamp; all other identity and body bytes matter. */
function comparable(text: string): string {
	return text.replace(/^Sent: [^\n]*\n/m, '');
}

export function sameMailContent(first: string, second: string): boolean {
	return comparable(first) === comparable(second);
}

const REQUIRED_HEADERS = ['From', 'To', 'Sent', 'ID', 'Kind'];

/**
 * Every header before the first blank line except the generated Sent: sender, recipient, ID, kind
 * and any reply or notice binding. Undefined unless each line is a header, each required header
 * appears exactly once and no header repeats, so a malformed or padded copy never matches.
 */
function envelope(text: string): string | undefined {
	const end = text.indexOf('\n\n');
	if (end === -1) return undefined;
	const lines = text.slice(0, end).split('\n');
	const names = lines.map((line) => /^([A-Za-z-]+): /.exec(line)?.[1]);
	if (names.some((name) => name === undefined) || new Set(names).size !== names.length)
		return undefined;
	if (!REQUIRED_HEADERS.every((name) => names.includes(name))) return undefined;
	return lines.filter((line) => !line.startsWith('Sent: ')).join('\n');
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Enough of a message to give the same three answers about its ID after it is deleted. */
export function mailFingerprints(text: string): { content: string; envelope: string | null } {
	const headers = envelope(text);
	return {
		content: digest(comparable(text)),
		envelope: headers === undefined ? null : digest(headers),
	};
}

/** A fixed message ID is already published at the recipient with different content. */
export class MailIdentityConflictError extends Error {
	constructor() {
		super('Mail publication identity conflicts with retained content.');
		this.name = 'MailIdentityConflictError';
	}
}

/** The retained copy has exactly this attempt's envelope: only the message text differs. */
class MailTextConflictError extends MailIdentityConflictError {
	constructor() {
		super();
		this.name = 'MailTextConflictError';
	}
}

/**
 * For a send whose fixed ID records a one-time event, such as a reader's confirmation of one
 * message: a retained copy with the same envelope means the event was already delivered, perhaps
 * by an attempt that died before recording it, so that ID stands as the outcome whatever its
 * wording, once communications are confirmed open. Any other conflict or failure still throws.
 */
export const alreadyPublished =
	(id: string) =>
	async (error: unknown): Promise<string> => {
		if (!(error instanceof MailTextConflictError)) throw error;
		await assertCommunicationsOpen();
		return id;
	};

/** Check inbox, archive, then the retired list: a message only moves in that direction. */
export async function publishedMailMatches(
	root: string,
	id: string,
	body: string,
): Promise<boolean> {
	for (const folder of ['inbox', 'archive']) {
		const path = join(root, folder, `${id}.md`);
		const previous = await (folder === 'archive' ? retainedText(path) : optionalText(path));
		if (previous === undefined) continue;
		if (!sameMailContent(previous, body)) {
			const attempted = envelope(body);
			if (attempted !== undefined && envelope(previous) === attempted)
				throw new MailTextConflictError();
			throw new MailIdentityConflictError();
		}
		return true;
	}
	const retired = await findRetiredMail(root, id);
	if (!retired) return false;
	const attempt = mailFingerprints(body);
	if (attempt.content === retired.content) return true;
	if (attempt.envelope !== null && attempt.envelope === retired.envelope)
		throw new MailTextConflictError();
	throw new MailIdentityConflictError();
}
