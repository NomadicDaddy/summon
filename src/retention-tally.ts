import { setTimeout as delay } from 'node:timers/promises';

const BATCH = 64;
/** One file in the way never stops the rest, but it is reported. */
export const UNCHECKED = 'could not be checked';
export const UNDELETED = 'could not be deleted';
export const LEFTOVER = 'delivery records could not be deleted';

export interface RetentionCount {
	remove: number;
	keep: Record<string, number>;
}

export interface RetentionPace {
	/** True once the window is closing: nothing more is deleted. */
	stopped: () => boolean;
	/** The rest between batches, so mail and the window always come first. */
	pauseMs: number;
	/** How long one look at the operator's release stands. Tests use 0. */
	recheckMs?: number;
}

/** Files that something kept the pass from checking or deleting. */
export function failures({ keep }: RetentionCount): number {
	return [UNCHECKED, UNDELETED, LEFTOVER].reduce((sum, reason) => sum + (keep[reason] ?? 0), 0);
}

/** Counts one family for one seat, and paces the deletions. */
export function retentionTally(
	pace: RetentionPace,
	allowed: (fresh?: boolean) => Promise<boolean> = () => Promise.resolve(!pace.stopped()),
) {
	const count: RetentionCount = { remove: 0, keep: {} };
	let since = 0;
	return {
		count,
		/** Ask before every deletion. */
		allowed,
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
