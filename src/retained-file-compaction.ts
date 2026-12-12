import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { missing } from './mail-files.ts';
import { isRetainedRecordName, packedFile, retainedFileDatabaseName } from './retained-files.ts';

const maxRecordBytes = 4 * 1024 * 1024;

export interface RetainedFileProof {
	name: string;
	identity: string;
	sha256: string;
	bytes: number;
}

function digest(data: Uint8Array): string {
	return createHash('sha256').update(data).digest('hex');
}

async function plainDirectory(directory: string): Promise<void> {
	if (!isAbsolute(directory) || resolve(directory) !== (await realpath(directory)))
		throw new Error(
			'Retention directory must be an exact path with no linked ancestors. On Windows, use the full long path.',
		);
	if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid retention directory.');
}

function identity(info: Awaited<ReturnType<typeof lstat>>): string {
	if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !info.ino)
		throw new Error('Retention record is linked, nonplain, or has unknown identity.');
	return [info.dev, info.ino, info.size, info.birthtimeMs, info.mtimeMs].join(':');
}

async function fileObservation(directory: string, name: string) {
	if (!isRetainedRecordName(name)) throw new Error('Invalid retained record name.');
	const path = join(directory, name);
	const before = await lstat(path).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	if (!before) return undefined;
	const expected = identity(before);
	if (before.size > maxRecordBytes) throw new Error('Retention record exceeds its size bound.');
	const file = await open(path, 'r');
	try {
		if (identity(await file.stat()) !== expected) throw new Error('Retention input changed.');
		const data = Buffer.alloc(before.size + 1);
		const { bytesRead } = await file.read(data, 0, data.length, 0);
		if (
			bytesRead !== before.size ||
			identity(await file.stat()) !== expected ||
			identity(await lstat(path)) !== expected
		)
			throw new Error('Retention input changed.');
		const content = data.subarray(0, bytesRead);
		return {
			proof: { name, identity: expected, sha256: digest(content), bytes: bytesRead },
			content,
		};
	} finally {
		await file.close();
	}
}

/** Physical evidence only. Eligibility and an offline store boundary must be established separately. */
export async function observeRetainedFile(
	directory: string,
	name: string,
): Promise<RetainedFileProof | undefined> {
	await plainDirectory(directory);
	return (await fileObservation(directory, name))?.proof;
}

function exactBytes(expected: RetainedFileProof, content: Uint8Array): boolean {
	return content.length === expected.bytes && digest(content) === expected.sha256;
}

function proofNames(candidates: RetainedFileProof[]): void {
	if (
		!candidates.length ||
		new Set(candidates.map(({ name }) => name)).size !== candidates.length ||
		candidates.some(
			({ name, sha256, bytes }) =>
				!isRetainedRecordName(name) ||
				!/^[a-f0-9]{64}$/.test(sha256) ||
				!Number.isSafeInteger(bytes) ||
				bytes < 0 ||
				bytes > maxRecordBytes,
		)
	)
		throw new Error('Invalid retention candidate list.');
}

/** Reads and restores only a previously proven exact record, including after partial retirement. */
async function verifiedPacked(directory: string, expected: RetainedFileProof) {
	const record = await packedFile(join(directory, expected.name), 0, expected.bytes + 1);
	if (!record || record.size !== expected.bytes || !exactBytes(expected, record.bytes))
		throw new Error('Archived retention bytes do not match the preview.');
	return record.bytes;
}

async function expectedLocal(directory: string, candidate: RetainedFileProof) {
	const local = await fileObservation(directory, candidate.name);
	if (
		local &&
		(local.proof.identity !== candidate.identity ||
			local.proof.sha256 !== candidate.sha256 ||
			local.proof.bytes !== candidate.bytes)
	)
		throw new Error('Retention input differs from the preview.');
	return local?.content;
}

/**
 * The caller owns writer and reaper exclusion for the whole offline operation. Rechecks bind
 * loose names to the preview and stop if that boundary or any observed input changes. Preserve
 * the complete bytes in a committed database before retiring the first loose name.
 */
export async function compactRetainedFiles(
	directory: string,
	candidates: RetainedFileProof[],
	assertOffline: () => Promise<void>,
): Promise<void> {
	proofNames(candidates);
	await assertOffline();
	await plainDirectory(directory);
	const path = join(directory, retainedFileDatabaseName);
	const existing = await lstat(path).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	if (existing) identity(existing);
	const pending = [];
	for (const candidate of candidates) {
		const local = await expectedLocal(directory, candidate);
		if (local !== undefined) pending.push({ candidate, content: local });
		else await verifiedPacked(directory, candidate);
	}
	if (pending.length === 0) return;
	await assertOffline();
	const stage = `${path}.${randomUUID()}.stage`;
	try {
		if (existing) await copyFile(path, stage, constants.COPYFILE_EXCL);
		else await writeFile(stage, '', { flag: 'wx', mode: 0o600 });
		const store = new DatabaseSync(stage);
		try {
			store.exec(
				'PRAGMA synchronous = FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS files (name TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT',
			);
			const insert = store.prepare(
				'INSERT INTO files (name, content) VALUES (?, ?) ON CONFLICT(name) DO NOTHING',
			);
			const lookup = store.prepare('SELECT content FROM files WHERE name = ?');
			for (const { candidate, content } of pending) {
				insert.run(candidate.name, content);
				const retained = lookup.get(candidate.name)?.content;
				if (!(retained instanceof Uint8Array) || !exactBytes(candidate, retained))
					throw new Error('Retained record conflicts with the preview.');
			}
			store.exec('COMMIT');
		} finally {
			store.close();
		}
		await assertOffline();
		await rename(stage, path);
	} finally {
		await unlink(stage).catch((error: unknown) => {
			if (!missing(error)) throw error;
		});
	}
	for (const candidate of candidates) {
		await assertOffline();
		await verifiedPacked(directory, candidate);
		if ((await expectedLocal(directory, candidate)) !== undefined)
			await unlink(join(directory, candidate.name));
	}
}

/** Restore never replaces a newer loose file. A crash can leave both exact copies safely. */
export async function restoreRetainedFiles(
	directory: string,
	candidates: RetainedFileProof[],
	assertOffline: () => Promise<void>,
): Promise<void> {
	proofNames(candidates);
	await assertOffline();
	await plainDirectory(directory);
	for (const candidate of candidates) {
		const bytes = await verifiedPacked(directory, candidate);
		await assertOffline();
		const local = await fileObservation(directory, candidate.name);
		if (local) {
			if (!exactBytes(candidate, local.content))
				throw new Error('Retention restore would overwrite a different file.');
			continue;
		}
		const output = join(directory, candidate.name);
		const staged = `${output}.${randomUUID()}.restore`;
		try {
			await writeFile(staged, bytes, { flag: 'wx', mode: 0o600 });
			await link(staged, output);
		} finally {
			await unlink(staged).catch((error: unknown) => {
				if (!missing(error)) throw error;
			});
		}
		const restored = await fileObservation(directory, candidate.name);
		if (!restored || !exactBytes(candidate, restored.content))
			throw new Error('Restored record does not match the preview.');
	}
}
