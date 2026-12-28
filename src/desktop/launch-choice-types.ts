import type { LaunchChoice, LaunchOptions } from '../launch-choice.ts';

/** Where the operator's latest change for one teammate stands. */
export interface LaunchChoiceResult {
	phase:
		'restarting' | 'waiting' | 'confirmed' | 'different' | 'not-restarted' | 'ended' | 'saved';
	/** Epoch milliseconds. */
	at: number;
	/** Ready to show. */
	text: string;
	/** The first answer after the restart, read at `at`. */
	answer?: { model: string; effort?: string };
	/** Offered as "Restart with the previous settings" after a failure. */
	previous?: LaunchChoice;
}

export interface LaunchChoiceView {
	options: LaunchOptions;
	/** What is saved; empty when nothing is set. */
	choice: LaunchChoice;
	/** What the teammate's record last kept; that can be older than `result.answer`. */
	observed?: { model: string; effort?: string; at: number };
	/** The running launch this view describes; null when the teammate isn't running here. */
	launch: string | null;
	/** Why a restart has to wait. */
	blocked?: string;
	result?: LaunchChoiceResult;
}
