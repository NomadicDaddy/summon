import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { missing } from './mail-files.ts';

export const retainedFileDatabaseName = '.retained-v1.sqlite';
const recordName =
	/^(?:[a-f0-9]{64}(?:\.failure)?\.json|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:md|json|read|confirmed))$/;

export function isRetainedRecordName(name: string): boolean {
	return recordName.test(name);
}

interface RetainedRead {
	bytes: Uint8Array;
	size: number;
}

async function readDatabase<T>(
	directory: string,
	read: (database: DatabaseSync) => T,
): Promise<T | undefined> {
	const path = join(directory, retainedFileDatabaseName);
	const info = await lstat(path).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	if (!info) return undefined;
	if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid retained record database.');
	const database = new DatabaseSync(path, { readOnly: true });
	try {
		database.exec('PRAGMA trusted_schema = OFF');
		return read(database);
	} finally {
		database.close();
	}
}

/** Original filenames are authoritative while a copied-store conversion is incomplete. */
export async function retainedText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, 'utf8');
	} catch (error: unknown) {
		if (!missing(error)) throw error;
	}
	const record = await packedFile(path, 0, -1);
	return record === undefined ? undefined : Buffer.from(record.bytes).toString('utf8');
}

export async function packedFile(
	path: string,
	offset: number,
	limit: number,
): Promise<RetainedRead | undefined> {
	return readDatabase(dirname(path), (database) => {
		const row = database
			.prepare(
				'SELECT length(content) AS size, substr(content, ?, ?) AS bytes FROM files WHERE name = ?',
			)
			.get(offset + 1, limit < 0 ? Number.MAX_SAFE_INTEGER : limit, basename(path));
		if (!row) return undefined;
		if (row.size === 0 && row.bytes === null) return { size: 0, bytes: new Uint8Array() };
		if (typeof row.size !== 'number' || !(row.bytes instanceof Uint8Array))
			throw new Error('Invalid retained record.');
		return { size: row.size, bytes: row.bytes };
	});
}

export async function retainedFileNames(directory: string): Promise<string[]> {
	const loose = await readdir(directory).catch((error: unknown) => {
		if (missing(error)) return [];
		throw error;
	});
	const packed =
		(await readDatabase(directory, (database) =>
			database
				.prepare('SELECT name FROM files ORDER BY name')
				.all()
				.map((row) => {
					if (typeof row.name !== 'string' || !isRetainedRecordName(row.name))
						throw new Error('Invalid retained record name.');
					return row.name;
				}),
		)) ?? [];
	return [...new Set([...loose.filter((name) => name !== retainedFileDatabaseName), ...packed])];
}
