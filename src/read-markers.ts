import { join } from 'node:path';

import { folderNames } from './folder-names.ts';
import { statePath } from './mail-read.ts';
import { mailboxPath } from './mailbox.ts';
import { retainedText } from './retained-files.ts';

interface Markers {
	names: readonly string[];
	present: Set<string>;
	valid: Set<string>;
}

const known = new Map<string, Markers>();

async function markersIn(directory: string): Promise<Markers> {
	const names = await folderNames(directory);
	const held = known.get(directory);
	if (held?.names === names) return held;
	const present = new Set(names.filter((entry) => entry.endsWith('.read')));
	const valid = held?.valid ?? new Set<string>();
	for (const id of valid) if (!present.has(`${id}.read`)) valid.delete(id);
	const markers = { names, present, valid };
	known.set(directory, markers);
	return markers;
}

/**
 * Which of `name`'s messages have been read, from one listing of the marker folder. An inbox can
 * hold thousands of read messages, and the receivers ask again on every change, so opening each
 * marker every time kept the disk busy. A marker's content is checked once, when it is first seen,
 * so an empty one never counts as read.
 */
export async function readMarkers(name: string): Promise<(id: string) => Promise<boolean>> {
	const { present, valid } = await markersIn(join(mailboxPath(name), 'delivery'));
	return async (id) => {
		if (!present.has(`${id}.read`)) return false;
		if (valid.has(id)) return true;
		const read = !!(await retainedText(statePath(name, id, 'read')));
		if (read) valid.add(id);
		return read;
	};
}
