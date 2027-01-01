import { lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { errorCode, missing, writeFlushed } from './mail-files.ts';

/** How long a move waits for a program that has a file in there open for a moment. */
const MOVE_RETRY_MS = 3000;

type Move = readonly [original: string, archived: string];

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function absent(path: string): Promise<boolean> {
	return lstat(path).then(
		() => false,
		(error: unknown) => {
			if (missing(error)) return true;
			throw error;
		},
	);
}

async function move(from: string, to: string): Promise<void> {
	const startedAt = performance.now();
	for (;;) {
		try {
			await rename(from, to);
			return;
		} catch (error: unknown) {
			const busy = ['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error) ?? '');
			if (!busy || performance.now() - startedAt >= MOVE_RETRY_MS) throw error;
		}
		await delay(50);
	}
}

/** Put the originals back, newest first. Returns where those are that could not go back. */
async function moveBack(moved: readonly Move[]): Promise<string[]> {
	const stranded: string[] = [];
	for (const [original, archived] of moved.toReversed())
		await move(archived, original).catch(() => stranded.push(archived));
	return stranded;
}

/**
 * Archive a teammate before its removal. The registration is copied, because it stays until the
 * removal is through. Everything else is moved: a message that arrives meanwhile is either in the
 * moved mailbox or refused to its sender, never deleted unseen. `archive.json` comes last, so it
 * says that the archive is complete. On a failure everything goes back and this throws.
 * @param record The registration file.
 * @param sources Each original and its name in the archive; one that doesn't exist is left out.
 */
export async function archiveBeforeRemoval(
	slug: string,
	destination: string,
	record: string,
	sources: readonly (readonly [original: string, name: string])[],
): Promise<void> {
	await mkdir(destination, { recursive: true, mode: 0o700 });
	const moved: Move[] = [];
	try {
		const registration = await readFile(record);
		const copy = join(destination, basename(record));
		await writeFlushed(copy, registration);
		if (!registration.equals(await readFile(copy)))
			throw new Error(`The copy of ${record} differs from the original.`);
		for (const [original, name] of sources) {
			if (await absent(original)) continue;
			const archived = join(destination, name);
			try {
				await move(original, archived);
			} catch (error: unknown) {
				throw new Error(`${original} could not be moved: ${reason(error)}`, {
					cause: error,
				});
			}
			moved.push([original, archived]);
		}
		await writeFlushed(
			join(destination, 'archive.json'),
			JSON.stringify({ name: slug, archivedAt: new Date().toISOString(), status: 'saved' }),
		);
	} catch (error: unknown) {
		const stranded = await moveBack(moved);
		if (stranded.length === 0)
			await rm(destination, { recursive: true, force: true }).catch(() => undefined);
		const outcome =
			stranded.length === 0
				? 'Nothing was removed.'
				: `These could not be put back and are safe where they are now: ${stranded.join(', ')}.`;
		throw new Error(`${slug} was not archived. ${outcome} ${reason(error)}`, { cause: error });
	}
}
