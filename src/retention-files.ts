import type { Stats } from 'node:fs';

import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { errorCode, missing } from './mail-files.ts';
import { storageRoot } from './store.ts';

export const RETENTION_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** A reason in the clean-up's own words. It never holds a path, a message ID or message text. */
export class RetentionProblem extends Error {}

/** Any other error may name a private file, so only its code is passed on. */
export function plainProblem(error: unknown): string {
	if (error instanceof RetentionProblem) return error.message;
	const code = errorCode(error);
	return `A file could not be read or changed${code ? ` (${code})` : ''}.`;
}

/** The entry itself, never what a link points to; `undefined` when it is gone. */
export async function entryAt(path: string): Promise<Stats | undefined> {
	return lstat(path).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
}

/** File names in a store folder. A link or junction on the way there is refused, not followed. */
export async function plainNames(directory: string): Promise<string[]> {
	const root = storageRoot();
	let at = root;
	for (const part of relative(root, directory).split(sep)) {
		if (part === '..') throw new RetentionProblem('A retention folder is outside the store.');
		at = join(at, part);
		const info = await entryAt(at);
		if (!info) return [];
		if (!info.isDirectory() || info.isSymbolicLink())
			throw new RetentionProblem('A retention folder is redirected or is not a folder.');
	}
	return readdir(directory);
}

/** Changes whenever a file in the folder is added, removed or replaced. */
export async function folderStamp(directory: string): Promise<string> {
	const info = await entryAt(directory);
	return info ? `${info.mtimeMs}:${info.ctimeMs}` : 'none';
}

type Age = 'old' | 'recent' | 'unknown';

/** Strictly older than the limit by the latest of these times; a future or missing time is unknown. */
export function ageOf(times: number[], now: number, limit = RETENTION_AGE_MS): Age {
	const latest = Math.max(...times);
	if (!times.every(Number.isFinite) || latest > now) return 'unknown';
	return now - latest > limit ? 'old' : 'recent';
}

export function plainFile(info: Stats): boolean {
	return info.isFile() && !info.isSymbolicLink() && info.nlink === 1;
}
