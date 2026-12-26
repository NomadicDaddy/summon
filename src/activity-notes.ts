import { join } from 'node:path';
import { z } from 'zod';

import { ACTIVITY_RETENTION_MS } from './activity-retention.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';

const notesSchema = z.array(z.object({ at: z.number().int(), text: z.string().min(1).max(200) }));
/** Something that happened to a teammate at one moment; it has no length and changes no state. */
export type ActivityNote = z.infer<typeof notesSchema>[number];

const pathFor = (name: string): string => join(runtimePath(name), 'activity-notes.json');

/** Oldest first, and never one older than the history itself is kept. */
export async function readActivityNotes(name: string, now: number): Promise<ActivityNote[]> {
	const raw = await optionalText(pathFor(name));
	if (raw === undefined) return [];
	return notesSchema.parse(JSON.parse(raw)).filter(({ at }) => at >= now - ACTIVITY_RETENTION_MS);
}

async function rewrite(name: string, added: ActivityNote[], now: number): Promise<void> {
	const path = pathFor(name);
	await locked(`${path}.lock`, async () => {
		const raw = await optionalText(path);
		const body = JSON.stringify([...(await readActivityNotes(name, now)), ...added]);
		if (body !== raw) await atomicWrite(path, body);
	});
}

export function addActivityNote(name: string, text: string, at = Date.now()): Promise<void> {
	return rewrite(name, [{ at, text }], at);
}

export async function tidyActivityNotes(name: string, now: number): Promise<void> {
	if ((await optionalText(pathFor(name))) !== undefined) await rewrite(name, [], now);
}
