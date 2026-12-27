/** Someone a post or a mail is from or to: a teammate's slug, the operator, or the Room itself. */
export type PulseParty = { kind: 'operator' | 'room' } | { kind: 'seat'; slug: string };

/** The same text for the same party, and for nobody else. */
export const partyKey = (party: PulseParty): string =>
	party.kind === 'seat' ? party.slug : `:${party.kind}`;

/** One Room post as a line between two parties. It carries no text. */
export interface PulseLink {
	id: number;
	at: number;
	from: PulseParty;
	to: PulseParty;
	/** Whom the post addresses besides `to`. It reaches them by way of the Room. */
	onward: PulseParty[];
}

/** One mail from a teammate to another. Nothing else about it leaves the main process. */
export interface PulseMail {
	id: string;
	at: number;
	from: string;
	to: string;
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
	/** The last hour's mail between teammates, oldest first. */
	mails: PulseMail[];
	/** Newest first. */
	questions: PulseQuestion[];
	slots: PulseSlot[];
	/** Why the slots could not be read; the rest of the picture stands. */
	slotProblem?: string;
}
