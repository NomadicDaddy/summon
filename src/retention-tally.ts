import { setTimeout as delay } from 'node:timers/promises';

const BATCH = 64;

export interface RetentionCount {
	remove: number;
	keep: Record<string, number>;
}

export interface RetentionPace {
	/** True once the window is closing: nothing more is deleted. */
	stopped: () => boolean;
	/** The rest between batches, so mail and the window always come first. */
	pauseMs: number;
}

/** Counts one family for one seat, and paces the deletions. */
export function retentionTally(pace: RetentionPace) {
	const count: RetentionCount = { remove: 0, keep: {} };
	let since = 0;
	return {
		count,
		stopped: pace.stopped,
		remove: (): void => {
			count.remove += 1;
		},
		keep: (reason: string, files = 1): void => {
			if (files) count.keep[reason] = (count.keep[reason] ?? 0) + files;
		},
		/** Call after each deletion; true when a batch just ended. */
		breathe: async (): Promise<boolean> => {
			since += 1;
			if (since < BATCH) return false;
			since = 0;
			await delay(pace.pauseMs);
			return true;
		},
	};
}

export type RetentionTally = ReturnType<typeof retentionTally>;
