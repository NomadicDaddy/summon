import { constants, type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { atomicWrite, locked, optionalText } from './mail-files.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const lineSchema = z
	.object({
		id: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
		at: z.iso.datetime(),
		from: z.string().min(1).max(64),
		content: hash,
		envelope: hash.nullable(),
	})
	.strict();
/** What stays of a message that retention deleted, so the same fixed ID is still recognised. */
export type RetiredMail = z.infer<typeof lineSchema>;

const LINE_LIMIT = 1024;
const retiredPath = (root: string): string => join(root, 'retired-mail.jsonl');

function parseLine(line: string): RetiredMail | undefined {
	try {
		return lineSchema.parse(JSON.parse(line) as unknown);
	} catch {
		return undefined;
	}
}

/** Complete lines only: whatever follows the last newline is an append that never finished. */
function completeLines(text: string): string[] {
	return text.split('\n').slice(0, -1);
}

/** Every line, or `undefined` when a complete line can't be read and retention must stop here. */
export async function retiredMail(root: string): Promise<Map<string, RetiredMail> | undefined> {
	const entries = new Map<string, RetiredMail>();
	for (const line of completeLines((await optionalText(retiredPath(root))) ?? '')) {
		const entry = parseLine(line);
		if (!entry) return undefined;
		entries.set(entry.id, entry);
	}
	return entries;
}

/** For a send: only this ID's line matters, and damage elsewhere never stops mail. */
export async function findRetiredMail(root: string, id: string): Promise<RetiredMail | undefined> {
	const text = await optionalText(retiredPath(root));
	if (!text?.includes(id)) return undefined;
	return completeLines(text)
		.filter((line) => line.includes(id))
		.map(parseLine)
		.findLast((entry) => entry?.id === id);
}

/** Drop the start of an unfinished line, so the next one never joins on to it. */
async function endOfLastLine(file: FileHandle): Promise<number> {
	const { size } = await file.stat();
	const start = Math.max(0, size - LINE_LIMIT);
	const { buffer, bytesRead } = await file.read(Buffer.alloc(LINE_LIMIT), 0, LINE_LIMIT, start);
	const newline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
	if (newline < 0 && start > 0) throw new Error('The retired mail list is damaged.');
	const end = newline < 0 ? 0 : start + newline + 1;
	if (end < size) await file.truncate(end);
	return end;
}

/** The line is on disk before this returns: the message it stands for is deleted next. */
export async function appendRetiredMail(root: string, entry: RetiredMail): Promise<void> {
	const line = `${JSON.stringify(lineSchema.parse(entry))}\n`;
	if (Buffer.byteLength(line) > LINE_LIMIT) throw new Error('Oversized retired mail line.');
	const path = retiredPath(root);
	await locked(`${path}.lock`, async () => {
		const file = await open(path, constants.O_RDWR | constants.O_CREAT, 0o600);
		try {
			await file.write(line, await endOfLastLine(file));
			await file.sync();
		} finally {
			await file.close();
		}
	});
}

/** Rewrite the list without the lines `keep` rejects; a damaged list is left alone. */
export async function pruneRetiredMail(
	root: string,
	keep: (entry: RetiredMail) => boolean,
): Promise<void> {
	const path = retiredPath(root);
	await locked(`${path}.lock`, async () => {
		const entries = await retiredMail(root);
		if (!entries) return;
		const kept = [...entries.values()].filter(keep);
		if (kept.length === entries.size) return;
		const text = kept.map((entry) => `${JSON.stringify(entry)}\n`).join('');
		// An empty list after a power cut would read as if nothing had ever been deleted.
		await atomicWrite(path, text, undefined, true);
	});
}
