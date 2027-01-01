import {
	chmod,
	constants,
	copyFile,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { errorCode, missing, writeFlushed } from './mail-files.ts';

const MOVE_RETRY_MS = 3000;

/** How many files are checked at once; every one waits for the disk. */
const CHECKS_AT_ONCE = 16;

async function absent(path: string): Promise<boolean> {
	return lstat(path).then(
		() => false,
		(error: unknown) => {
			if (missing(error)) return true;
			throw error;
		},
	);
}

/** The files below a path as paths relative to it; a single file is the one entry ''. */
async function filesBelow(path: string): Promise<string[]> {
	const info = await lstat(path).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	if (!info) return [];
	if (info.isFile()) return [''];
	if (!info.isDirectory()) throw new Error(`${path} is neither a file nor a folder.`);
	const nested = await Promise.all(
		(await readdir(path)).map(async (name) =>
			(await filesBelow(join(path, name))).map((below) => join(name, below)),
		),
	);
	return nested.flat().sort();
}

/** Wait until the disk has a file. Windows flushes only one that is open for writing. */
async function flushFile(path: string): Promise<void> {
	// A copy of a write-protected file is write-protected, too.
	await chmod(path, 0o600);
	const file = await open(path, 'r+');
	try {
		await file.sync();
	} finally {
		await file.close();
	}
}

/** The two steps that a test replaces to see what a failing disk leaves behind. */
const DISK = {
	copy: (original: string, copy: string): Promise<void> =>
		copyFile(original, copy, constants.COPYFILE_EXCL),
	flush: flushFile,
};

/** Copy one file, compare the copy with its original, then wait until the disk has it. */
async function archiveFile(original: string, copy: string, disk: typeof DISK): Promise<void> {
	try {
		await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
		await disk.copy(original, copy);
		if (!(await readFile(original)).equals(await readFile(copy)))
			throw new Error('the copy differs from the original.');
		await disk.flush(copy);
	} catch (error: unknown) {
		// A sender's temporary file goes as soon as its message stands beside it.
		if (await absent(original)) return rm(copy, { force: true });
		throw new Error(
			`${original} could not be archived safely: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

async function archiveOne(original: string, copy: string, disk: typeof DISK): Promise<void> {
	if (await absent(original)) return;
	const files = await filesBelow(original);
	for (let start = 0; start < files.length; start += CHECKS_AT_ONCE) {
		const copies = files
			.slice(start, start + CHECKS_AT_ONCE)
			.map((file) => archiveFile(join(original, file), join(copy, file), disk));
		// After a failure the archive is deleted, so no copy may still be writing into it.
		await Promise.allSettled(copies);
		await Promise.all(copies);
	}
}

/**
 * Copy a teammate's files into a new archive folder, before anything of the teammate goes. Every
 * copy is compared and on the disk before `archive.json` is written, which therefore says that the
 * archive is complete. On any failure the unfinished archive goes, and this throws.
 * @param sources Each original and its name in the archive; an absent original is left out.
 */
export async function archiveBeforeRemoval(
	slug: string,
	destination: string,
	sources: readonly (readonly [original: string, name: string])[],
	disk = DISK,
): Promise<void> {
	await mkdir(destination, { recursive: true, mode: 0o700 });
	try {
		for (const [original, name] of sources)
			await archiveOne(original, join(destination, name), disk);
		await writeFlushed(
			join(destination, 'archive.json'),
			JSON.stringify({ name: slug, archivedAt: new Date().toISOString(), status: 'saved' }),
		);
	} catch (error: unknown) {
		await rm(destination, { recursive: true, force: true }).catch(() => undefined);
		throw new Error(
			`Nothing was removed, because the archive is not complete. ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

/** Windows refuses to move or remove what another program has open. */
async function whenFree(operation: () => Promise<void>): Promise<void> {
	const startedAt = performance.now();
	for (;;) {
		try {
			await operation();
			return;
		} catch (error: unknown) {
			const busy = ['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error) ?? '');
			if (!busy || performance.now() - startedAt >= MOVE_RETRY_MS) throw error;
		}
		await delay(50);
	}
}

/**
 * Take an original away by moving it over its copy, never by deleting it: what changed or arrived
 * after the copy was made comes along. A folder that gets another file meanwhile is done again.
 */
export async function moveOntoArchive(original: string, copy: string): Promise<void> {
	while (!(await absent(original))) {
		try {
			await moveOnce(original, copy);
		} catch (error: unknown) {
			// A sender's temporary file may go by itself meanwhile; the next round sees that.
			if (!missing(error) || !(await absent(original))) throw error;
		}
	}
}

async function moveOnce(original: string, copy: string): Promise<void> {
	if (!(await lstat(original)).isDirectory()) return whenFree(() => rename(original, copy));
	await mkdir(copy, { recursive: true, mode: 0o700 });
	for (const name of await readdir(original))
		await moveOntoArchive(join(original, name), join(copy, name));
	await whenFree(() => rmdir(original)).catch((error: unknown) => {
		if (errorCode(error) !== 'ENOTEMPTY') throw error;
	});
}
