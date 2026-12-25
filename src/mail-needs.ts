import { open } from 'node:fs/promises';
import { join } from 'node:path';

import { missing, optionalText } from './mail-files.ts';
import { packedFile, retainedFileNames } from './retained-files.ts';
import { entryAt, folderStamp, plainNames } from './retention-files.ts';
import { storageRoot } from './store.ts';

export const messageFile = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.md$/;
const uuid = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g;
const HEADER_BYTES = 2048;
const FOLDERS = ['archive', 'inbox'];

export interface MailNeeds {
	/** Messages named by a hold. */
	held: ReadonlySet<string>;
	/** Every message in the reply chain of held mail or of mail in any inbox. */
	context: ReadonlySet<string>;
	refresh: () => Promise<void>;
	refreshHolds: () => Promise<void>;
}

/** The headers of a message, or `undefined` when it isn't in this folder. */
async function headers(path: string): Promise<string | undefined> {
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
	return start && Buffer.from(start).toString('utf8').split('\n\n', 1)[0];
}

const parentOf = (text: string | undefined): string | undefined =>
	/^In-Reply-To: ([a-f0-9-]{36})$/m.exec(text ?? '')?.[1];

/**
 * What unhandled and held mail still needs, across every mailbox: a reply names a message that
 * lies in the replier's mailbox, not in the one the reply was sent to.
 */
export async function mailNeeds(): Promise<MailNeeds> {
	const mailboxes = join(storageRoot(), 'mailboxes');
	const held = new Set<string>();
	const context = new Set<string>();
	const seenInbox = new Set<string>();
	const holdStamps = new Map<string, string>();
	const archivedIn = new Map<string, string[]>();

	const roots = async (): Promise<string[]> => {
		const found: string[] = [];
		for (const name of await plainNames(mailboxes)) {
			const root = join(mailboxes, name);
			if (!(await entryAt(root))?.isFile()) found.push(root);
		}
		return found;
	};
	/** The messages this one answers. Fixed IDs could exist in more than one mailbox. */
	const parents = async (id: string): Promise<string[]> => {
		// Mail archived after the index was made is looked for in every mailbox.
		const places = archivedIn.get(id) ?? (await roots());
		const found: string[] = [];
		for (const root of places)
			for (const folder of FOLDERS) {
				const parent = parentOf(await headers(join(root, folder, `${id}.md`)));
				if (parent) found.push(parent);
			}
		return found;
	};
	const follow = async (first: string | undefined): Promise<void> => {
		const waiting = first ? [first] : [];
		// Kept apart until the walk is complete: after a failed read, the next one must start over.
		const walk = new Set<string>();
		for (let id = waiting.pop(); id; id = waiting.pop()) {
			if (context.has(id) || walk.has(id)) continue;
			walk.add(id);
			waiting.push(...(await parents(id)));
		}
		for (const id of walk) context.add(id);
	};
	const refreshHolds = async (): Promise<void> => {
		for (const root of await roots()) {
			const folder = join(root, 'holds');
			const stamp = await folderStamp(folder);
			if (stamp === holdStamps.get(root)) continue;
			for (const name of await plainNames(folder)) {
				if (!name.endsWith('.json')) continue;
				const text = (await optionalText(join(folder, name))) ?? '';
				for (const [id] of text.matchAll(uuid)) {
					held.add(id);
					await follow(id);
				}
			}
			holdStamps.set(root, stamp);
		}
	};
	const refresh = async (): Promise<void> => {
		await refreshHolds();
		for (const root of await roots())
			for (const name of await plainNames(join(root, 'inbox'))) {
				const path = join(root, 'inbox', name);
				if (seenInbox.has(path) || !messageFile.test(name)) continue;
				await follow(parentOf(await headers(path)));
				seenInbox.add(path);
			}
	};

	for (const root of await roots()) {
		await plainNames(join(root, 'archive'));
		for (const name of await retainedFileNames(join(root, 'archive'))) {
			const id = messageFile.exec(name)?.[1];
			if (id) archivedIn.set(id, [...(archivedIn.get(id) ?? []), root]);
		}
	}
	await refresh();
	return { held, context, refresh, refreshHolds };
}
