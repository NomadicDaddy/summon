/** Someone a Room post is from or to: a teammate's slug, the operator, or the Room itself. */
export type PulseParty = { kind: 'operator' | 'room' } | { kind: 'seat'; slug: string };

/** One Room post as a line between two parties. It carries no text. */
export interface PulseLink {
	id: number;
	at: number;
	from: PulseParty;
	to: PulseParty;
}

/** A Room question of the last day that the operator has neither answered nor replied to. */
export interface PulseQuestion {
	id: number;
	at: number;
	slug: string;
	kind: 'approval' | 'question';
}

/** A held test slot. A run started without a lease is not in the lease file. */
export interface PulseSlot {
	slot: string;
	slug: string;
	since: number;
}

/** What the window reads for Pulse beyond the roster snapshot it already has. */
export interface PulseReading {
	/** The last hour's posts, oldest first. */
	links: PulseLink[];
	/** Newest first. */
	questions: PulseQuestion[];
	slots: PulseSlot[];
	/** Why the slots could not be read; the rest of the picture stands. */
	slotProblem?: string;
}
