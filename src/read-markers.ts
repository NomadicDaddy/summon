import { join } from 'node:path';

import { statePath } from './mail-read.ts';
import { mailboxPath } from './mailbox.ts';
import { retainedFileNames, retainedText } from './retained-files.ts';

const validated = new Map<string, Set<string>>();

/**
 * Which of `name`'s messages have been read, from one listing of the marker folder. An inbox can
 * hold thousands of read messages, and the receivers ask again on every change, so opening each
 * marker every time kept the disk busy. A marker's content is checked once, when it is first seen,
 * so an empty one never counts as read.
 */
export async function readMarkers(name: string): Promise<(id: string) => Promise<boolean>> {
	const directory = join(mailboxPath(name), 'delivery');
	const present = new Set(
		(await retainedFileNames(directory)).filter((entry) => entry.endsWith('.read')),
	);
	const valid = validated.get(directory) ?? new Set<string>();
	for (const id of valid) if (!present.has(`${id}.read`)) valid.delete(id);
	validated.set(directory, valid);
	return async (id) => {
		if (!present.has(`${id}.read`)) return false;
		if (valid.has(id)) return true;
		const read = !!(await retainedText(statePath(name, id, 'read')));
		if (read) valid.add(id);
		return read;
	};
}
