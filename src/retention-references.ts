import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { missing } from './mail-files.ts';
import { entryAt, plainNames, RetentionProblem } from './retention-files.ts';
import { storageRoot } from './store.ts';

const FILE_LIMIT_BYTES = 32 * 1024 * 1024;
const uuid = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g;

interface Scanned {
	mtimeMs: number;
	size: number;
	ids: string[];
	prefixes: string[];
}

export interface MailReferences {
	/** Look again at the files that can newly name an old message. */
	refresh: () => Promise<void>;
	names: (id: string) => boolean;
}

/** Cards often shorten an ID to its first eight characters. Full IDs are matched whole instead. */
function shortIds(text: string): string[] {
	const found = new Set<string>();
	for (const [run] of text.replace(uuid, ' ').matchAll(/[a-f0-9]{8,}/g))
		for (let start = 0; start + 8 <= run.length; start += 1)
			found.add(run.slice(start, start + 8));
	return [...found];
}

/**
 * Every message ID named by the Board (retired cards included), questions, claims, schedules and
 * the saved state of any seat, which covers unfinished sends, the response watchdog and checkpoint
 * packages. A file that can't be read stops retention, because it might name a message.
 * @param goneRuns Scheduled runs that go in this pass, or would: a run's notice has the run's ID, and
 * being named among the schedules no longer keeps it.
 */
export async function mailReferences(
	goneRuns: ReadonlySet<string> = new Set(),
): Promise<MailReferences> {
	const files = new Map<string, Scanned>();
	let changed = true;
	let ids = new Set<string>();
	let prefixes = new Set<string>();

	const schedules = join(storageRoot(), 'schedules');

	const scanFile = async (path: string, board: boolean): Promise<void> => {
		const info = await entryAt(path);
		if (!info) return;
		const known = files.get(path);
		if (known?.mtimeMs === info.mtimeMs && known.size === info.size) return;
		if (!info.isFile() || info.size > FILE_LIMIT_BYTES)
			throw new RetentionProblem('A file that may name old mail could not be checked.');
		const text = await readFile(path, 'utf8').catch((error: unknown) => {
			if (missing(error)) return '';
			throw error;
		});
		const lower = text.toLowerCase();
		const named = new Set(lower.match(uuid) ?? []);
		if (dirname(path) === schedules) for (const id of goneRuns) named.delete(id);
		changed = true;
		files.set(path, {
			mtimeMs: info.mtimeMs,
			size: info.size,
			ids: [...named],
			prefixes: board ? shortIds(lower) : [],
		});
	};
	const scanFolder = async (folder: string, board = false): Promise<void> => {
		for (const name of await plainNames(folder)) {
			const path = join(folder, name);
			if (/\.(?:json|jsonl|md|ref)$/.test(name)) await scanFile(path, board);
			else if (board && (await entryAt(path))?.isDirectory()) await scanFolder(path, board);
		}
	};
	const collect = (): void => {
		if (!changed) return;
		changed = false;
		ids = new Set([...files.values()].flatMap((file) => file.ids));
		prefixes = new Set([...files.values()].flatMap((file) => file.prefixes));
	};
	const refresh = async (): Promise<void> => {
		await scanFolder(join(storageRoot(), 'board'), true);
		for (const folder of ['attention', 'claims']) await scanFolder(join(storageRoot(), folder));
		await scanFolder(schedules);
		collect();
	};

	const runtime = join(storageRoot(), 'runtime');
	await plainNames(runtime);
	const seats = await readdir(runtime, { withFileTypes: true }).catch((error: unknown) => {
		if (missing(error)) return [];
		throw error;
	});
	for (const seat of seats) {
		const path = join(runtime, seat.name);
		if (!seat.isFile()) await scanFolder(path);
		else if (seat.name.endsWith('.json')) await scanFile(path, false);
	}
	await refresh();
	return { refresh, names: (id) => ids.has(id) || prefixes.has(id.slice(0, 8)) };
}
