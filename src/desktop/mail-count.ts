import { join } from 'node:path';

import { folderNames } from '../folder-names.ts';
import { operatorOnly } from '../mail-identity.ts';
import { mailboxPath } from '../mailbox.ts';

interface Counted {
	inbox: readonly string[];
	delivery: readonly string[];
	unread: number;
}

const counted = new Map<string, Counted>();

/** Operator-only counts; never returns message names or opens message bodies. */
export async function unreadMailCount(name: string): Promise<number> {
	operatorOnly();
	const mailbox = mailboxPath(name);
	const [inbox, delivery] = await Promise.all([
		folderNames(join(mailbox, 'inbox')),
		folderNames(join(mailbox, 'delivery')),
	]);
	const held = counted.get(mailbox);
	if (held?.inbox === inbox && held.delivery === delivery) return held.unread;
	const read = new Set(
		delivery.filter((file) => file.endsWith('.read')).map((file) => file.slice(0, -5)),
	);
	const unread = inbox.filter(
		(file) => file.endsWith('.md') && !read.has(file.slice(0, -3)),
	).length;
	counted.set(mailbox, { inbox, delivery, unread });
	return unread;
}
