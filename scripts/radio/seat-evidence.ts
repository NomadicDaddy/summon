// What explains a seat that wasn't Ready, kept in the take's folder before the run root goes
// (remediation-20261210-radio-stand-in-seat-ends-at-start). It copies only from that seat's own two
// folders inside the run root, <store>/runtime/<seat> and <run root>/stand-in/<seat>, never through
// a link, and with every private path form replaced.
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { redactText } from './path-where.ts';
import { inside } from './store-guard.ts';

/** The folder under the run root where each stand-in leaves its last words. */
export const STAND_IN_FOLDER = 'stand-in';
const KEPT = /\.(?:json|jsonl|trace|txt)$/;
const LIMIT_BYTES = 256 * 1024;
const seatName = /^[a-z][a-z0-9_-]{0,31}$/;

export interface SeatEvidence {
	slug: string;
	/** As the Team Window recorded the session's end; absent when it recorded none. */
	exitCode?: number;
	endReason?: string;
	/** The launch phase the seat's last activity record holds: connecting, logging-in or startup. */
	phase?: string;
	/** The files kept, relative to the take's folder. */
	files: string[];
	/** Files left out, with the reason. */
	skipped: string[];
}

async function json(path: string): Promise<Record<string, unknown>> {
	const text = await readFile(path, 'utf8').catch(() => '{}');
	try {
		const value: unknown = JSON.parse(text);
		return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * How the seat's session ended, from the window's own session history: its own exit if there was
 * one, because the player closes the window before this is read.
 */
async function lastEnd(
	store: string,
	slug: string,
): Promise<Pick<SeatEvidence, 'endReason' | 'exitCode'>> {
	const { entries } = await json(join(store, 'logs', 'session-history.json'));
	const ends = (Array.isArray(entries) ? (entries as Record<string, unknown>[]) : [])
		.filter(({ member, state }) => member === slug && state !== 'started')
		.toSorted((a, b) => String(a.at).localeCompare(String(b.at)));
	const end = ends.findLast(({ state }) => state === 'exited') ?? ends.at(-1);
	return {
		...(typeof end?.reason === 'string' ? { endReason: end.reason } : {}),
		...(typeof end?.exitCode === 'number' ? { exitCode: end.exitCode } : {}),
	};
}

/** Copy one of the seat's folders, file by file; a folder that isn't there has nothing to keep. */
async function keepFolder(
	source: { runRoot: string; folder: string },
	target: { out: string; name: string },
	forms: readonly string[],
	evidence: SeatEvidence,
): Promise<void> {
	const info = await lstat(source.folder).catch(() => undefined);
	if (!info) return;
	const skip = (name: string, reason: string) => evidence.skipped.push(`${name}: ${reason}`);
	const real = await realpath(source.folder);
	if (
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		!inside(await realpath(source.runRoot), real)
	)
		return void skip(target.name, 'not a folder of the run root');
	await mkdir(join(target.out, target.name), { recursive: true });
	for (const name of (await readdir(source.folder)).sort()) {
		const file = await lstat(join(source.folder, name)).catch(() => undefined);
		if (!file) continue;
		if (!file.isFile()) skip(name, 'not a plain file');
		else if (!KEPT.test(name)) skip(name, 'not a kind that is kept');
		else if (file.size > LIMIT_BYTES) skip(name, `larger than ${String(LIMIT_BYTES)} bytes`);
		else {
			const text = await readFile(join(source.folder, name), 'utf8');
			await writeFile(join(target.out, target.name, name), redactText(text, forms));
			evidence.files.push(`${target.name}/${name}`);
		}
	}
}

/** Keep what explains each of these seats. One seat's trouble never costs another's evidence. */
export async function keepSeatEvidence(
	run: { runRoot: string; store: string; out: string },
	slugs: readonly string[],
	forms: readonly string[],
): Promise<SeatEvidence[]> {
	const kept: SeatEvidence[] = [];
	for (const slug of slugs) {
		if (!seatName.test(slug)) throw new Error('A seat to keep evidence for has no valid name.');
		const evidence: SeatEvidence = { slug, files: [], skipped: [] };
		kept.push(evidence);
		try {
			const runtime = join(run.store, 'runtime', slug);
			Object.assign(evidence, await lastEnd(run.store, slug));
			const { launch } = await json(join(runtime, 'activity.json'));
			const phase = (launch as { phase?: unknown } | undefined)?.phase;
			if (typeof phase === 'string') evidence.phase = phase;
			for (const [folder, part] of [
				[runtime, 'runtime'],
				[join(run.runRoot, STAND_IN_FOLDER, slug), 'stand-in'],
			] as const)
				await keepFolder(
					{ runRoot: run.runRoot, folder },
					{ out: run.out, name: `seats/${slug}/${part}` },
					forms,
					evidence,
				);
		} catch (error: unknown) {
			evidence.skipped.push(error instanceof Error ? error.message : String(error));
		}
	}
	return kept;
}
