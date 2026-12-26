import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import type { AgentActivity } from './agent-activity.ts';

import { tidyActivityNotes } from './activity-notes.ts';
import { ACTIVITY_RETENTION_MS } from './activity-retention.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { appendRuntimeFault } from './runtime-faults.ts';
import { readHeartbeat } from './session-heartbeat.ts';
import { sessionEnded } from './session-lock.ts';
import { listAgentSlugs, loadAgent } from './store.ts';

const HIBERNATED = 'Hibernated';
/** Heartbeats come every 5 seconds. A longer silence than this was sleep, not a slow write. */
const SILENCE_MS = 60_000;

const lineSchema = z.object({
	at: z.iso.datetime(),
	launch: z.string().nullable(),
	state: z.enum(['ready', 'busy', 'needs-user', 'resting', 'offline', 'unknown']),
	text: z.string().max(120).optional(),
});
export type ActivityLine = z.infer<typeof lineSchema>;
type Change = Omit<ActivityLine, 'at'>;
type CurrentActivity = () => Promise<AgentActivity | undefined>;

const pathFor = (name: string): string => join(runtimePath(name), 'activity-history.jsonl');
const time = (line: ActivityLine): number => Date.parse(line.at);
const isOpen = (line: ActivityLine): boolean => !['offline', 'unknown'].includes(line.state);

function parseLines(raw: string): { lines: ActivityLine[]; damaged: boolean } {
	const lines: ActivityLine[] = [];
	// A crash can cut the last line off, or leave bytes behind it that are no line at all.
	let damaged = raw !== '' && !raw.endsWith('\n');
	for (const text of raw.split('\n').filter(Boolean)) {
		try {
			lines.push(lineSchema.parse(JSON.parse(text) as unknown));
		} catch {
			damaged = true;
		}
	}
	return { lines, damaged };
}

/** Lines that expired are left out here too, so their text is never shown before a prune. */
export async function readActivityHistory(name: string, now: number): Promise<ActivityLine[]> {
	return retained(parseLines((await optionalText(pathFor(name))) ?? '').lines, now);
}

/** The last 7 days, and the one line before them that says how they began, without its text. */
function retained(lines: ActivityLine[], now: number): ActivityLine[] {
	const first = lines.findIndex((line) => time(line) >= now - ACTIVITY_RETENTION_MS);
	const kept = first < 0 ? [] : lines.slice(first);
	const before = first < 0 ? lines.at(-1) : lines[first - 1];
	if (!before) return kept;
	const { text, ...carried } = before;
	return [text === HIBERNATED ? before : carried, ...kept];
}

/**
 * The one writer. `decide` sees the last line under the file's lock; undefined changes nothing,
 * and 'close' ends a line whose session is gone without a word. A status waits for this lock, and
 * posts and mail wait for the status, so nothing slow may run in here.
 */
async function update(
	name: string,
	decide: (
		last: ActivityLine | undefined,
	) => Change | 'close' | undefined | Promise<Change | 'close' | undefined>,
): Promise<void> {
	const path = pathFor(name);
	await locked(`${path}.lock`, async () => {
		const { lines, damaged } = parseLines((await optionalText(path)) ?? '');
		const now = Date.now();
		const last = lines.at(-1);
		const added: ActivityLine[] = [];
		const add = (change: Change, at: number): void => {
			const previous = added.at(-1) ?? last;
			if (previous?.state === change.state && previous.text === change.text) return;
			// A clock set back must not put a line before the one it follows.
			const from = Math.max(at, previous ? time(previous) : 0);
			added.push({ at: new Date(from).toISOString(), ...change });
		};
		const hibernation = (await loadAgent(name))?.hibernation;
		const decided = await decide(last);
		const next: Change | 'close' | undefined = hibernation?.active
			? { launch: last?.launch ?? null, state: 'offline', text: HIBERNATED }
			: decided;
		if (next && last && isOpen(last)) {
			const beat = await readHeartbeat(name);
			const seen = Math.max(time(last), beat?.nonce === last.launch ? beat.at : 0);
			const replaced = next === 'close' || next.launch !== last.launch;
			if (replaced || (beat?.nonce === last.launch && now - seen > SILENCE_MS))
				add({ launch: last.launch, state: 'unknown' }, Math.min(seen, now));
		}
		if (next && next !== 'close')
			add(next, hibernation?.active ? Math.min(hibernation.changedAt, now) : now);
		const all = [...lines, ...added];
		const kept = retained(all, now);
		const body = (part: ActivityLine[]): string =>
			part.map((line) => `${JSON.stringify(line)}\n`).join('');
		if (damaged || body(kept) !== body(all)) await atomicWrite(path, body(kept));
		else if (added.length) await appendFile(path, body(added), { mode: 0o600 });
	});
}

const reported = new Set<string>();

/** Activity history is evidence, not control: losing a line never stops what it describes. */
async function safely(name: string, work: () => Promise<void>): Promise<void> {
	try {
		await work();
	} catch (error: unknown) {
		const text = `Activity history of ${name}: ${error instanceof Error ? error.message : String(error)}`;
		if (reported.has(text)) return;
		reported.add(text);
		// Only the operator's own processes may write a runtime fault.
		if (process.env.SUMMON_AGENT) console.error(text);
		else
			await appendRuntimeFault(
				{ level: 'warning', source: 'activity.history', text: text.slice(0, 1024) },
				new Date().toISOString(),
			).catch(() => console.error(text));
	}
}

function fromActivity(activity: AgentActivity): Change {
	const change = {
		launch: activity.nonce,
		state: activity.state === 'idle' ? 'ready' : activity.state,
	} as const;
	return activity.state === 'idle' || !activity.workingOn
		? change
		: { ...change, text: activity.workingOn };
}

/** A launch and every status go through here, inside the lock that orders `activity.json`. */
export function recordActivity(name: string, activity: AgentActivity): Promise<void> {
	return safely(name, () => update(name, () => fromActivity(activity)));
}

/** A raised hand stays Needs you while the seat rests behind it. */
export function recordResting(name: string, launch: string, waiting: boolean): Promise<void> {
	return safely(name, () =>
		update(name, (last) =>
			waiting || last?.launch !== launch || !isOpen(last)
				? undefined
				: { launch, state: 'resting' },
		),
	);
}

/** A rest can outlive its session, so only a line that still rests goes back to its status. */
export function recordRestEnded(name: string, current: CurrentActivity): Promise<void> {
	return safely(name, () =>
		update(name, async (last) => {
			if (last?.state !== 'resting') return undefined;
			const activity = await current();
			return activity?.nonce === last.launch ? fromActivity(activity) : undefined;
		}),
	);
}

/** Both the session and its window report an end, sometimes long after the next launch. */
export function recordEnded(name: string, launch: string): Promise<void> {
	return safely(name, () =>
		update(name, (last) =>
			last?.launch === launch ? { launch, state: 'offline' } : undefined,
		),
	);
}

/** The saved record decides: `update` writes Hibernated, and only a release is left for here. */
export function recordHibernation(name: string, current: CurrentActivity): Promise<void> {
	return safely(name, async () => {
		const released = !(await loadAgent(name))?.hibernation?.active;
		const ended = released && (await sessionEnded(name));
		await update(name, async (last) => {
			if (last?.text !== HIBERNATED || last.state !== 'offline') return undefined;
			const activity = await current();
			return activity && activity.nonce === last.launch && !ended
				? fromActivity(activity)
				: { launch: last.launch, state: 'offline' };
		});
	});
}

/** Call before each heartbeat, while the file still holds the one before it. */
export async function recordSilence(name: string, launch: string): Promise<void> {
	await safely(name, async () => {
		const beat = await readHeartbeat(name);
		if (beat?.nonce !== launch || Date.now() - beat.at <= SILENCE_MS) return;
		await update(name, (last) => {
			if (last?.launch !== launch || !isOpen(last)) return undefined;
			const { state, text } = last;
			return { launch, state, ...(text === undefined ? {} : { text }) };
		});
	});
}

/**
 * Whether an open line's session is gone. The proof can start a process, so a seat that was heard
 * from just now is left for the next sweep, and nobody may wait for a lock meanwhile.
 */
async function abandoned(name: string, last: ActivityLine): Promise<boolean> {
	if (!isOpen(last)) return false;
	const beat = await readHeartbeat(name);
	if (beat?.nonce === last.launch && Date.now() - beat.at < SILENCE_MS) return false;
	return sessionEnded(name);
}

/** Delete what expired for every seat, and close lines whose session ended without a word. */
export async function tidyActivityHistory(): Promise<void> {
	// One seat at a time: after a sleep every heartbeat is old, and each proof starts a process.
	for (const name of await listAgentSlugs()) {
		await safely(name, () => tidyActivityNotes(name, Date.now()));
		await safely(name, async () => {
			const raw = await optionalText(pathFor(name));
			if (raw === undefined && !(await loadAgent(name))?.hibernation?.active) return;
			const checked = parseLines(raw ?? '').lines.at(-1);
			const gone = checked !== undefined && (await abandoned(name, checked));
			await update(name, (last) =>
				gone && last && isOpen(last) && last.launch === checked.launch
					? 'close'
					: undefined,
			);
		});
	}
}
