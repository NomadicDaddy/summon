import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { assertNotesLimit } from './notes-limit.ts';
import { storageRoot } from './storage-root.ts';

/** Markdown beside the record, holding the notes that accumulate as sessions run. */
export function notesPath(slug: string): string {
	return join(storageRoot(), `${slug}.md`);
}

/** Append to a teammate's durable notes under the shared notes lock. */
export async function appendNote(slug: string, note: string): Promise<void> {
	const target = notesPath(slug);
	await locked(`${target}.lock`, async () => {
		const existing = (await optionalText(target)) ?? '';
		const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
		const updated = `${existing}${separator}${note.trim()}\n`;
		assertNotesLimit(updated);
		await atomicWrite(target, updated);
	});
}

/** Startup includes the complete bounded active notes; oversized files require owner compaction. */
export async function readNotes(slug: string): Promise<string> {
	const text = await readFile(notesPath(slug), 'utf8').catch(() => '');
	assertNotesLimit(text);
	return text;
}
