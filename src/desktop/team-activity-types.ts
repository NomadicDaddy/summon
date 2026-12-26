import type { ActivityNote } from '../activity-notes.ts';

export type TeamActivityState =
	'busy' | 'ready' | 'resting' | 'needs-you' | 'offline' | 'no-record';

/** Times are epoch milliseconds. `open` marks the state that still holds now. */
export interface TeamActivitySpan {
	state: TeamActivityState;
	from: number;
	to: number;
	open?: true;
	/** What a busy or needs-you teammate was working on, or why an offline one is. */
	text?: string;
}

export interface TeamActivityRow {
	slug: string;
	name: string;
	/** Why there is no record, when the history could not be read. */
	problem?: string;
	/** Without gaps from the left edge of the range to now. */
	spans: TeamActivitySpan[];
	/** What the operator changed for this teammate, oldest first. */
	notes: ActivityNote[];
}
