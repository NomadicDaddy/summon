import { stat } from 'node:fs/promises';

import type { LocalEvent } from '../local-room.ts';

import { cachedLocalEvents } from '../local-room.ts';
import { decidedQuestion } from '../room-question.ts';
import { leasePath, slotLeaseStatus } from '../slot-lease.ts';
import { readableError } from './ipc-error.ts';
import { addresseeReader } from './pulse-address.ts';
import { mailReader } from './pulse-mail.ts';
import { PULSE_LINK_MS } from './pulse-times.ts';
import {
	partyKey,
	type PulseLink,
	type PulseParty,
	type PulseReading,
	type PulseSlot,
} from './pulse-types.ts';

/**
 * How long a question waits on the operator here. Most older ones were overtaken without an answer:
 * on 25 December 2026 the Room held 2,569 unanswered questions, 12 of them from the last day.
 */
export const PULSE_QUESTION_MS = 24 * 60 * 60_000;

type PulseEvent = Pick<
	LocalEvent,
	'answer' | 'at' | 'closing' | 'id' | 'question' | 'replyTo' | 'sender' | 'text'
>;

/** A CLI post comes from a script or a terminal, which has no place in the picture. */
function partyOf({ sender }: PulseEvent): PulseParty | undefined {
	if (sender.kind === 'agent') return { kind: 'seat', slug: sender.id };
	return sender.kind === 'user' ? { kind: 'operator' } : undefined;
}

/**
 * What an operator's post deals with: the post it replies to, and every one it names by number.
 * Phillip answers a list in one post, "118856: yes" on each line (#119045).
 */
const dealtWith = ({ replyTo, text }: PulseEvent): (null | number)[] => [
	replyTo,
	...(text.match(/\d+/g) ?? []).map(Number),
];

/**
 * Links and waiting questions from the Room's newest posts, with whom each post addresses already
 * worked out. A teammate's text is not read here. The Room keeps every post there ever was, so this
 * walks back only as far as the oldest question it lists.
 */
export function readPulseRoom(
	events: readonly PulseEvent[],
	now: number,
	addressees: ReadonlyMap<number, PulseParty[]> = new Map(),
): Pick<PulseReading, 'links' | 'questions'> {
	const old = events.findLastIndex(({ at }) => now - Date.parse(at) > PULSE_QUESTION_MS);
	const recent = events.slice(old + 1);
	const decided = new Set(
		recent.flatMap((event) => [
			decidedQuestion(event),
			...(event.sender.kind === 'user' ? dealtWith(event) : []),
		]),
	);
	const links: PulseLink[] = [];
	const questions: PulseReading['questions'] = [];
	for (const event of recent) {
		const at = Date.parse(event.at);
		const { id, question, replyTo, sender } = event;
		if (question && sender.kind === 'agent' && !decided.has(id))
			questions.unshift({ id, at, slug: sender.id, kind: question.kind });
		const from = partyOf(event);
		if (!from || now - at > PULSE_LINK_MS) continue;
		const parent = replyTo === null ? undefined : events.findLast(({ id }) => id === replyTo);
		const to = (parent && partyOf(parent)) ?? { kind: 'room' };
		const direct = [partyKey(from), partyKey(to)];
		const onward = (addressees.get(id) ?? []).filter(
			(party) => !direct.includes(partyKey(party)),
		);
		links.push({ id, at, from, to, onward });
	}
	return { links, questions };
}

/**
 * The held slots, read again only when the lease file has changed: it keeps every past run, so
 * reading it is far dearer than asking for its date (Roger #118836).
 */
export function slotReader(
	path: () => string = leasePath,
	read: typeof slotLeaseStatus = slotLeaseStatus,
): () => Promise<PulseSlot[]> {
	let version: string | undefined;
	let slots: PulseSlot[] = [];
	return async () => {
		const file = await stat(path()).catch((error: unknown) => {
			if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
			throw error;
		});
		if (!file) return [];
		const found = `${file.mtimeMs}:${file.size}`;
		if (found !== version) {
			slots = (await read()).flatMap(({ lease, slot }) =>
				lease
					? [{ slot, slug: lease.owner.seat, since: Date.parse(lease.acquiredAt) }]
					: [],
			);
			version = found;
		}
		return slots;
	};
}

const heldSlots = slotReader();
const addresseesOf = addresseeReader();
const recentMail = mailReader();

export async function readPulse(now = Date.now()): Promise<PulseReading> {
	const events = await cachedLocalEvents();
	const old = events.findLastIndex(({ at }) => now - Date.parse(at) > PULSE_LINK_MS);
	const [addressees, mails] = await Promise.all([
		addresseesOf(events.slice(old + 1)),
		recentMail(now),
	]);
	const read = { ...readPulseRoom(events, now, addressees), mails };
	try {
		return { ...read, slots: await heldSlots() };
	} catch (error: unknown) {
		return { ...read, slots: [], slotProblem: readableError(error) };
	}
}
