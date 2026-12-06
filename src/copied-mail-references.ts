import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

import type { MailReferenceInventory } from './mail-compaction-inputs.ts';

import { missing } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { retainedFileDatabaseName, retainedFileNames, retainedText } from './retained-files.ts';

const idPattern = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi;
const maxArtifactBytes = 16 * 1024 * 1024;

/** Conservatively pin every UUID mentioned by persisted mail, hold, runtime or Room state. */
export async function copiedMailReferences(root: string): Promise<MailReferenceInventory> {
	operatorOnly();
	if (resolve(root) !== root || (await realpath(root)) !== root)
		throw new Error('Reference inventory requires an exact, unlinked copy.');
	const pins = new Map<string, string[]>();
	const generation = createHash('sha256');
	let complete = true;
	function track(path: string, raw: string) {
		generation.update(JSON.stringify([path, raw]));
		const parts = path.split('/');
		const folder = parts.at(-2);
		const isMail = parts[0] === 'mailboxes' && parts.length === 4;
		const ownId = parts.at(-1)?.split('.')[0];
		let references = raw;
		if (isMail && folder === 'archive' && ownId)
			references = references.replace(`\nID: ${ownId}\n`, '\n');
		if (isMail && folder === 'sent-status')
			references = references.replace(/"id"\s*:\s*"([a-f0-9-]{36})"/, (field, id: string) =>
				id === ownId ? '' : field,
			);
		for (const id of new Set(
			[...references.matchAll(idPattern)].map(([match]) => match.toLowerCase()),
		)) {
			const existing = pins.get(id);
			if (existing) existing.push(path);
			else pins.set(id, [path]);
		}
	}
	async function scan(path: string): Promise<void> {
		const entry = await lstat(path).catch((error: unknown) => {
			if (missing(error)) return undefined;
			throw error;
		});
		if (!entry) return;
		const display = relative(root, path).split(sep).join('/');
		if (entry.isSymbolicLink()) {
			complete = false;
			return;
		}
		if (entry.isDirectory()) {
			const files = await readdir(path);
			if (files.includes(retainedFileDatabaseName)) {
				for (const name of (await retainedFileNames(path)).sort()) {
					const loose = files.includes(name);
					if (loose) await scan(join(path, name));
					else {
						const raw = await retainedText(join(path, name));
						if (raw === undefined || Buffer.byteLength(raw) > maxArtifactBytes)
							complete = false;
						else track(`${display}/${name}`, raw);
					}
				}
			} else for (const name of files.sort()) await scan(join(path, name));
		} else if (entry.isFile() && entry.size <= maxArtifactBytes) {
			const bytes = await readFile(path);
			let raw: string;
			try {
				raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
			} catch {
				complete = false;
				return;
			}
			track(display, raw);
		} else complete = false;
	}
	for (const name of [
		'attention',
		'board',
		'mailboxes',
		'room',
		'runtime',
		'schedules',
		join('integrations', 'telegram-state'),
	])
		await scan(join(root, name));
	return { complete, byId: pins, fingerprint: generation.update(String(complete)).digest('hex') };
}
