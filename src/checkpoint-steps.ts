import { join } from 'node:path';

import { atomicWrite, optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';

export const SLOW_CHECKPOINT_MS = 10_000;
const KEPT_ENTRIES = 20;

type CheckpointStep =
	'acknowledge' | 'holds' | 'mailbox' | 'room' | 'saved-state' | 'saving' | 'telegram';

/** Names of steps, times and counts only: never a text, sender or subject. */
export interface SlowCheckpoint {
	began: string;
	/** Still `running` when the command was ended from outside. */
	outcome: 'failed' | 'finished' | 'running';
	totalMs: number;
	steps: { step: CheckpointStep; ms: number }[];
	current?: CheckpointStep;
	/** Opened from the mailbox so far: every message for its header, the unread ones for their text. */
	mail: { headers: number; texts: number };
}

export interface CheckpointSteps {
	enter: (step: CheckpointStep) => void;
	opened: (part: keyof SlowCheckpoint['mail']) => void;
}

export const slowCheckpointsPath = (name: string): string =>
	join(runtimePath(name), 'slow-checkpoints.json');

function parsedEntries(text: string | undefined): SlowCheckpoint[] {
	try {
		const saved: unknown = JSON.parse(text ?? '[]');
		return Array.isArray(saved) ? (saved as SlowCheckpoint[]) : [];
	} catch {
		return [];
	}
}

/**
 * Saves the latest state of one entry beside the earlier ones. States that come while a write is
 * under way are saved together after it. A file that can't be read or written is left alone from
 * then on, because the checkpoint must not wait for it again and again.
 */
function entryWriter(name: string): {
	save: (entry: SlowCheckpoint) => void;
	settled: () => Promise<void>;
} {
	let latest: SlowCheckpoint | undefined;
	let earlier: SlowCheckpoint[] | undefined;
	let writing: Promise<void> | undefined;
	let failed = false;
	async function write(): Promise<void> {
		try {
			earlier ??= parsedEntries(await optionalText(slowCheckpointsPath(name)));
			while (latest) {
				const kept = [...earlier, latest].slice(-KEPT_ENTRIES);
				latest = undefined;
				await atomicWrite(slowCheckpointsPath(name), JSON.stringify(kept, null, '\t'));
			}
		} catch {
			failed = true;
		}
		writing = undefined;
	}
	return {
		save: (entry) => {
			if (failed) return;
			latest = structuredClone(entry);
			writing ??= write();
		},
		settled: async () => {
			await writing;
		},
	};
}

/**
 * Runs a checkpoint that holds its lock and, once that takes unusually long, leaves behind where it
 * is. The entry is renewed at every step and every `slowAfter`, so it survives an end from outside.
 */
export async function withCheckpointSteps<T>(
	name: string,
	action: (steps: CheckpointSteps) => Promise<T>,
	slowAfter = SLOW_CHECKPOINT_MS,
): Promise<T> {
	const began = performance.now();
	const entry: SlowCheckpoint = {
		began: new Date().toISOString(),
		outcome: 'running',
		totalMs: 0,
		steps: [],
		current: 'saved-state',
		mail: { headers: 0, texts: 0 },
	};
	let entered = began;
	let slow = false;
	const writer = entryWriter(name);
	function save(): void {
		entry.totalMs = Math.round(performance.now() - began);
		writer.save(entry);
	}
	function leave(): void {
		const now = performance.now();
		if (entry.current) entry.steps.push({ step: entry.current, ms: Math.round(now - entered) });
		entered = now;
	}
	const timer = setInterval(() => {
		slow = true;
		save();
	}, slowAfter);
	async function end(outcome: SlowCheckpoint['outcome']): Promise<void> {
		clearInterval(timer);
		if (!slow && performance.now() - began < slowAfter) return;
		leave();
		delete entry.current;
		entry.outcome = outcome;
		save();
		await writer.settled();
	}
	try {
		const result = await action({
			enter: (step) => {
				if (step === entry.current) return;
				leave();
				entry.current = step;
				if (slow) save();
			},
			opened: (part) => {
				entry.mail[part]++;
			},
		});
		await end('finished');
		return result;
	} catch (error: unknown) {
		await end('failed');
		throw error;
	}
}
