import { readListedMail } from './mail-read-index.ts';
import { pendingMessages } from './mailbox.ts';
import { readMarkers } from './read-markers.ts';

const MARKER_BATCH = 64;

/**
 * The unread messages of `name`'s inbox. An inbox can hold thousands of messages that were read long
 * ago, so which ones are unread comes from two folder listings and the read markers, and only those
 * are opened. An empty or missing marker leaves a message unread. `read` counts the rest unopened,
 * so a damaged message that has been read isn't noticed here; `--mail receive --pending` finds it.
 */
export async function readUnreadMail(name: string, opened?: () => void) {
	const files = await pendingMessages(name);
	const isRead = await readMarkers(name);
	const unread: string[] = [];
	for (let offset = 0; offset < files.length; offset += MARKER_BATCH) {
		const batch = files.slice(offset, offset + MARKER_BATCH);
		const read = await Promise.all(batch.map((file) => isRead(file.slice(0, -3))));
		unread.push(...batch.filter((_file, index) => !read[index]));
	}
	return {
		...(await readListedMail(name, unread, false, opened)),
		read: files.length - unread.length,
	};
}
