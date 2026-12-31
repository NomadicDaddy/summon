import { homedir } from 'node:os';

import { codexBinding, codexBoundAt, type OwnedCodexLaunch } from './codex-binding.ts';
import { codexSessionPath, transcriptTail } from './provider-model-info.ts';
import { MODEL_READ_LIMIT, modelRecord } from './provider-model-snapshots.ts';

export interface CodexUsageLimit {
	provider: 'codex';
	code: 'usage_limit_exceeded';
	observedAt: string;
}

export interface CodexTurnLog {
	/** The last turn event in the log is an end, so no turn is running. */
	ended: boolean;
	lastWriteAt: number;
	limit?: CodexUsageLimit;
}

interface TurnEvent {
	/** Completed, or interrupted, which Codex writes as `turn_aborted`. */
	ended: boolean;
	at: number;
	/** Null at a start and after a clean turn, otherwise Codex's structured code or 'other'. */
	error: null | string;
}

/** Only the structured turn fields are kept; message text never leaves this function. */
function turnEvent(line: string): TurnEvent | undefined {
	if (!line.includes('"task_') && !line.includes('"turn_aborted"')) return undefined;
	let event: Record<string, unknown>;
	try {
		event = modelRecord(JSON.parse(line) as unknown);
	} catch {
		return undefined; // A partial last write is not an observation.
	}
	const payload = modelRecord(event.payload);
	const aborted = payload.type === 'turn_aborted';
	if (
		event.type !== 'event_msg' ||
		(payload.type !== 'task_started' && payload.type !== 'task_complete' && !aborted) ||
		(payload.root_turn_id !== undefined && payload.root_turn_id !== payload.turn_id)
	)
		return undefined;
	const at = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : Number.NaN;
	if (!Number.isFinite(at)) return undefined;
	const code = modelRecord(payload.error).codex_error_info;
	const failed = aborted || (payload.error !== undefined && payload.error !== null);
	return {
		ended: payload.type !== 'task_started',
		at,
		error: failed ? (typeof code === 'string' ? code : 'other') : null,
	};
}

/**
 * Codex's own turn events since this launch began. A limit stays until a later turn completes
 * without an error, so another failure or the passing of time never clears it.
 */
export function codexTurnLog(text: string, since: number, lastWriteAt: number): CodexTurnLog {
	const events = text.split('\n').flatMap((line) => {
		const event = turnEvent(line);
		return event && event.at >= since ? [event] : [];
	});
	const decisive = events.findLast(
		({ ended, error }) => ended && (error === null || error === 'usage_limit_exceeded'),
	);
	return {
		ended: events.at(-1)?.ended === true,
		lastWriteAt,
		...(decisive?.error
			? {
					limit: {
						provider: 'codex' as const,
						code: 'usage_limit_exceeded' as const,
						observedAt: new Date(decisive.at).toISOString(),
					},
				}
			: {}),
	};
}

/** Enough for the last line; the log itself can be hundreds of megabytes. */
const LAST_LINE_LIMIT = 256 * 1024;

/**
 * When the last turn finished, if the log's very last line says so and this launch was already bound
 * to the thread. Codex writes nothing after it until the next turn. Anything else, a half-written line
 * included, proves nothing. Read fresh each time, because a stop may rest on it.
 */
export async function codexTurnFinishedAt(
	launch: OwnedCodexLaunch,
	thread: string,
): Promise<number | undefined> {
	const path = await codexSessionPath(homedir(), thread);
	if (!path) return;
	const { text } = await transcriptTail(path, LAST_LINE_LIMIT);
	if (!text.endsWith('\n')) return;
	const last = turnEvent(text.slice(text.lastIndexOf('\n', text.length - 2) + 1));
	return last?.ended && last.at >= (await codexBoundAt(launch)) ? last.at : undefined;
}

/** When the newest whole entry was written. On Windows the file's own time can be an hour behind it. */
function lastEntryAt(text: string): number {
	for (const line of text.split('\n').reverse()) {
		try {
			const at = Date.parse(String(modelRecord(JSON.parse(line) as unknown).timestamp));
			if (Number.isFinite(at)) return at;
		} catch {
			// A partial last write is not an entry.
		}
	}
	return 0;
}

/** A turn whose log has been quiet for this long may have broken off, so it no longer counts as running. */
export const TURN_QUIET_MS = 5 * 60 * 1000;

/** Of 7,337 turns, 95 wrote more than the usual 4 MiB and none more than 18 MiB. */
export const LONG_TURN_LIMIT = 32 * 1024 * 1024;

/**
 * Whether the log shows a turn of this launch that has started, hasn't finished, and wrote within the
 * last five minutes. When a turn has written so much that its start is out of reach, nothing is proven.
 * The launch itself is the boundary, because Codex binds the session seconds after its first turn starts.
 */
export async function codexTurnRunning(
	thread: string,
	launchedAt: number,
	now = Date.now(),
): Promise<boolean> {
	const path = await codexSessionPath(homedir(), thread);
	if (!path) return false;
	for (const limit of [MODEL_READ_LIMIT, LONG_TURN_LIMIT]) {
		const { text } = await transcriptTail(path, limit);
		const lastWriteAt = lastEntryAt(text);
		if (lastWriteAt && now - lastWriteAt >= TURN_QUIET_MS) return false;
		const last = text
			.split('\n')
			.map(turnEvent)
			.findLast((event) => event !== undefined);
		if (last) return !last.ended && last.at >= launchedAt;
	}
	return false;
}

const cache = new Map<string, { at: number; value: CodexTurnLog | undefined }>();

/** The current launch's bound Codex session, with a short cache for the two-second roster poll. */
export async function currentCodexTurnLog(
	name: string,
	nonce: string,
	since: string,
): Promise<CodexTurnLog | undefined> {
	const thread = await codexBinding({ name, nonce });
	const started = Date.parse(since);
	if (!thread || !Number.isFinite(started)) return undefined;
	const home = homedir();
	const key = `${process.env.CODEX_HOME ?? home}:${thread}:${nonce}`;
	const prior = cache.get(key);
	if (prior && Date.now() - prior.at < 15_000) return prior.value;
	const path = await codexSessionPath(home, thread);
	let value: CodexTurnLog | undefined;
	if (path) {
		const { text, observedAt } = await transcriptTail(path);
		value = codexTurnLog(text, started, Math.max(Date.parse(observedAt), lastEntryAt(text)));
	}
	if (cache.size > 64) cache.clear();
	cache.set(key, { at: Date.now(), value });
	return value;
}
