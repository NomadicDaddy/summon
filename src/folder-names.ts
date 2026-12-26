import { lstat } from 'node:fs/promises';

import { missing } from './mail-files.ts';
import { retainedFileNames } from './retained-files.ts';

interface Listing {
	stamp: string;
	at: number;
	names: readonly string[];
}

/** Two changes in one tick of the clock leave one date, so a date this fresh proves nothing yet. */
const SETTLED_MS = 2000;
const FULL_LIST_MS = 30_000;
const listings = new Map<string, Listing>();

/**
 * The record names in a folder, listed again only when the folder's own date has moved, and at least
 * every 30 seconds. Windows hands a listing over in small pieces: 20,000 names cost 430 file
 * operations, and the window's receivers, rest check and roster ask on every pass. The same array
 * comes back while nothing changed. It holds names only: a file rewritten in place doesn't move the
 * folder's date, and a last look before acting lists for itself.
 */
export async function folderNames(directory: string): Promise<readonly string[]> {
	const at = performance.now();
	const info = await lstat(directory, { bigint: true }).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	const stamp = info ? `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}` : '';
	const held = listings.get(directory);
	if (held?.stamp === stamp && at - held.at < FULL_LIST_MS) return held.names;
	listings.delete(directory);
	const names = Object.freeze(await retainedFileNames(directory));
	if (info && Date.now() - Number(info.mtimeMs) > SETTLED_MS)
		listings.set(directory, { stamp, at, names });
	return names;
}
