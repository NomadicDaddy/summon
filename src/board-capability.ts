import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { readActivity } from './agent-activity.ts';
import { atomicWrite, missing, optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { parseOwner, processAlive } from './process-owner.ts';
import { program } from './session-hosts.ts';
import { sessionHostFor, snapshotFor } from './session-presence.ts';
import { listAgentSlugs, storageRoot } from './store.ts';
import { readTeamStartup } from './team-startup.ts';

const reportPath = (kind: 'seat' | 'window', slug: string): string =>
	join(storageRoot(), 'board', 'capability', kind, `${slug}.json`);
const seatSchema = z
	.object({
		pid: z.number().int().positive(),
		lockNonce: z.uuid(),
		launchNonce: z.uuid(),
		version: z.literal(2),
	})
	.strict();
const windowSchema = z
	.object({
		pid: z.number().int().positive(),
		startedAt: z.iso.datetime(),
		launchReceipt: z.string().min(1),
		version: z.literal(2),
	})
	.strict();

export async function recordSeatBoardCapability(
	slug: string,
	lockNonce: string,
	launchNonce: string,
): Promise<void> {
	await atomicWrite(
		reportPath('seat', slug),
		JSON.stringify({
			pid: process.pid,
			lockNonce,
			launchNonce,
			version: 2,
		}),
	);
}

export async function recordWindowBoardCapability(
	startedAt: string,
	launchReceipt: string,
): Promise<void> {
	await atomicWrite(
		reportPath('window', 'current'),
		JSON.stringify({
			pid: process.pid,
			startedAt,
			launchReceipt,
			version: 2,
		}),
	);
}

async function readReport<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
	try {
		const raw = await optionalText(path);
		return raw === undefined ? undefined : schema.parse(JSON.parse(raw) as unknown);
	} catch {
		return undefined;
	}
}

async function seatLock(slug: string) {
	const lock = join(runtimePath(slug), 'session.lock');
	const raw = await optionalText(join(lock, 'owner.json'));
	if (raw === undefined) {
		const exists = await lstat(lock).then(
			() => true,
			(error: unknown) => {
				if (missing(error)) return false;
				throw error;
			},
		);
		if (!exists) return undefined;
	}
	const owner = raw && parseOwner(raw);
	if (!owner) throw new Error(`Board retirement cannot verify ${slug}'s session lock.`);
	if (!processAlive(owner.pid) && (owner.childPid === undefined || !processAlive(owner.childPid)))
		return undefined;
	return { ...owner, writtenAt: (await stat(join(lock, 'owner.json'))).mtimeMs };
}

/** Require capability from the running code, not a version on disk or an old readiness receipt. */
export async function assertBoardReadersCompatible(): Promise<void> {
	const window = await readReport(reportPath('window', 'current'), windowSchema);
	if (!window || window.startedAt !== (await readTeamStartup()))
		throw new Error('Board retirement needs a current v2 Team Window capability report.');
	const seats = await Promise.all(
		(await listAgentSlugs()).map(async (slug) => ({
			slug,
			owner: await seatLock(slug),
		})),
	);
	const facts = await snapshotFor(process.platform)([
		process.pid,
		window.pid,
		...seats.flatMap(({ owner }) => (owner ? [owner.pid] : [])),
	]).catch(() => undefined);
	if (!facts?.has(process.pid))
		throw new Error('Board retirement cannot verify local process identity.');
	const windowFacts = facts.get(window.pid);
	if (
		program(windowFacts?.name ?? '') !== 'electron' ||
		!windowFacts?.commandLine?.includes(window.launchReceipt)
	)
		throw new Error('Board retirement cannot verify the current Team Window launch.');
	for (const { slug, owner } of seats) {
		if (!owner) continue;
		const report = await readReport(reportPath('seat', slug), seatSchema);
		const host = facts.get(owner.pid);
		const activity = await readActivity(slug).catch(() => undefined);
		if (
			!report ||
			report.pid !== owner.pid ||
			report.lockNonce !== owner.nonce ||
			activity?.nonce !== report.launchNonce ||
			host?.startedAt === undefined ||
			host.startedAt > owner.writtenAt ||
			!sessionHostFor(host, slug)
		)
			throw new Error(`Board retirement cannot verify a current v2 capability for ${slug}.`);
	}
}
