import { join } from 'node:path';

import { withActiveSeatWrite } from './agent-activity.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { openLocalHistory } from './local-room-segments.ts';
import { historyReader } from './local-room-snapshot.ts';
import { readLocalHistory, rotateCommittedEvents } from './local-room-storage.ts';
import { atomicWrite, LockBusyError, locked } from './mail-files.ts';
import {
	assertGroupsMatchText,
	type PresenceResolver,
	resolveRoomGroups,
	type RoomGroups,
	validRoomGroups,
} from './room-groups.ts';
import {
	decidedQuestion,
	type RoomAnswer,
	type RoomClosing,
	type RoomQuestion,
	validQuestionEvent,
} from './room-question.ts';
import { storageRoot } from './store.ts';

export interface LocalEvent {
	id: number;
	at: string;
	sender: { kind: 'user' | 'agent' | 'cli'; id: string };
	text: string;
	replyTo: number | null;
	source: string;
	image?: string;
	question?: RoomQuestion;
	answer?: RoomAnswer;
	closing?: RoomClosing;
	groups?: RoomGroups;
}
export const localRoomPath = (): string => join(storageRoot(), 'room', 'events.json');
// Every receiver query answers from one validated snapshot, extended by appends and rotations
// rather than re-read in full (local-room-snapshot.ts). A post checks every archive's details again.
const history = historyReader((item, id, previous) => validEvent(item, id, previous));

/** The whole validated history, shared and frozen: callers copy before sorting or changing it. */
export const cachedLocalEvents = async (): Promise<readonly LocalEvent[]> =>
	(await history(localRoomPath())).events;

export async function localTail(count: number): Promise<number> {
	if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid room tail size.');
	return Math.max(0, (await localHead()) - count);
}

/** The last validated event id (not the array length, so stable-id retention can keep it). */
export const localHead = async (): Promise<number> => (await history(localRoomPath())).through;

export async function localEvents(): Promise<LocalEvent[]> {
	return validateEvents((await readLocalHistory(localRoomPath())).events);
}

function validEvent(item: unknown, id: number, previous: LocalEvent[]): boolean {
	if (!item || typeof item !== 'object') return false;
	const event = item as Partial<LocalEvent>;
	return (
		event.id === id &&
		typeof event.at === 'string' &&
		typeof event.text === 'string' &&
		typeof event.source === 'string' &&
		(event.image === undefined ||
			(typeof event.image === 'string' && /^[a-f0-9]{64}$/.test(event.image))) &&
		(event.replyTo === null ||
			(Number.isSafeInteger(event.replyTo) &&
				Number(event.replyTo) > 0 &&
				Number(event.replyTo) < event.id)) &&
		(event.sender?.kind === 'user' ||
			event.sender?.kind === 'agent' ||
			event.sender?.kind === 'cli') &&
		typeof event.sender.id === 'string' &&
		validRoomGroups(event.groups) &&
		validQuestionEvent(event, previous)
	);
}

function validateEvents(events: unknown): LocalEvent[] {
	if (!Array.isArray(events)) throw new Error('Invalid local room history.');
	const history = events as LocalEvent[];
	const noQuestion: LocalEvent[] = [];
	for (let index = 0; index < history.length; index++) {
		const event = history[index];
		// Room ids are contiguous and each answer or withdrawal refers to a validated earlier event.
		const replyTo = event?.answer || event?.closing ? event.replyTo : null;
		const question = typeof replyTo === 'number' ? history[replyTo - 1] : undefined;
		if (!validEvent(event, index + 1, question ? [question] : noQuestion))
			throw new Error('Invalid local room history.');
	}
	return history;
}

/**
 * Visit the validated history in id order. The whole history is validated before the first
 * event is passed on, so a caller's effects never follow a partly valid read.
 */
export async function scanLocalEvents(consume: (event: LocalEvent) => void) {
	const { events, through, liveStart } = await history(localRoomPath());
	for (const event of events) consume(event);
	return { through, liveStart };
}

async function scanSnapshot(
	snapshot: Awaited<ReturnType<typeof openLocalHistory>>,
	consume: (event: LocalEvent) => void,
) {
	const through = await snapshot.visit(async (item, id) => {
		const event = item as Partial<LocalEvent> | null;
		const asked = decidedQuestion(event);
		const question = asked === undefined ? undefined : await snapshot.find(asked);
		if (!validEvent(item, id, question ? [question as LocalEvent] : []))
			throw new Error('Invalid local room history.');
		consume(item as LocalEvent);
	});
	return { through, liveStart: snapshot.liveStart };
}

/** One-shot lookups keep only their matches and publish them after the whole scan succeeds. */
export async function scanLookupEvents(collect: (event: LocalEvent) => void) {
	return scanSnapshot(await openLocalHistory(localRoomPath()), collect);
}

function alreadyDecided({ closing, id, sender, text }: LocalEvent): string {
	return closing
		? `This question has been ${closing.kind} by ${sender.id} in #${id}: ${text}`
		: `This question has already been answered in #${id}.`;
}

/** The most UTF-16 code units one room message may hold. */
export const ROOM_TEXT_LIMIT = 4096;

export async function appendLocalEvent(
	input: Omit<LocalEvent, 'id' | 'at'>,
	resolvePresence?: PresenceResolver,
	beforePublication?: () => Promise<void>,
	lockAttempts?: number,
): Promise<LocalEvent> {
	if ((!input.text.trim() && !input.image) || input.text.length > ROOM_TEXT_LIMIT)
		throw new Error('Room messages require 1–4096 characters.');
	if (input.image !== undefined && !/^[a-f0-9]{64}$/.test(input.image))
		throw new Error('Invalid room image.');
	if (!validRoomGroups(input.groups)) throw new Error('Invalid room groups.');
	if (input.groups) assertGroupsMatchText(input.groups, input.text);
	// @online and @offline resolve here, at send time, outside the room lock (a presence read
	// starts a process snapshot). A mirror passes the groups its source already resolved.
	const groups =
		input.groups ?? (await resolveRoomGroups(input.text, input.sender, resolvePresence));
	// Reading and checking the archives takes a second or more, so it happens before the lock, which
	// others wait for. Whatever is wrong with them is reported by the read that counts, below.
	await history(localRoomPath()).catch(() => undefined);
	return locked(
		`${localRoomPath()}.lock`,
		async () => {
			const { events, through, liveStart } = await history(localRoomPath(), true);
			const asked = decidedQuestion(input);
			let question: LocalEvent | undefined;
			let decided: LocalEvent | undefined;
			let existing: LocalEvent | undefined;
			let hasReply = input.replyTo === null;
			let hasReplacement = input.closing?.replacedBy === undefined;
			for (const event of events) {
				if (event.id === asked) question = event;
				if (!decided && asked !== undefined && decidedQuestion(event) === asked)
					decided = event;
				if (event.id === input.closing?.replacedBy) hasReplacement = true;
				if (!existing && input.source !== 'local' && event.source === input.source)
					existing = event;
				if (event.id === input.replyTo) hasReply = true;
			}
			if (!validQuestionEvent(input, question ? [question] : []))
				throw new Error('Invalid room question or answer.');
			if (decided) {
				if (
					input.answer &&
					decided.text === input.text.trim() &&
					decided.answer?.choice === input.answer.choice
				)
					return decided;
				throw new Error(alreadyDecided(decided));
			}
			if (!hasReplacement) throw new Error('The replacing post is not in the local room.');
			if (existing) return existing;
			if (!hasReply) throw new Error('Reply target is not in the local room.');
			const event: LocalEvent = {
				...input,
				...(groups ? { groups } : {}),
				text: input.text.trim(),
				id: through + 1,
				at: new Date().toISOString(),
			};
			const live = await rotateCommittedEvents(events, liveStart);
			live.push(event);
			const write = async (): Promise<void> => {
				await beforePublication?.();
				await atomicWrite(localRoomPath(), JSON.stringify(live));
			};
			await (input.sender.kind === 'agent' ? withActiveSeatWrite(write) : write());
			return event;
		},
		lockAttempts,
	);
}

/** Keep a caller's durable source pending while the local Room publisher owns its lock. */
export async function tryAppendLocalEvent(input: Omit<LocalEvent, 'id' | 'at'>): Promise<boolean> {
	try {
		await appendLocalEvent(input, undefined, undefined, 1);
		return true;
	} catch (error: unknown) {
		if (error instanceof LockBusyError && error.path === `${localRoomPath()}.lock`)
			return false;
		throw error;
	}
}

export function appendLocalCommunication(
	input: Omit<LocalEvent, 'id' | 'at'>,
): Promise<LocalEvent> {
	return appendLocalEvent(input, undefined, assertCommunicationsOpen);
}

/** Up to 20 events and 28,000 bytes after `after`, sliced from the snapshot by id. */
export async function localPage(after: number) {
	if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid room cursor.');
	const snapshot = await history(localRoomPath());
	const { through } = snapshot;
	if (after > through) throw new Error('Cursor exceeds room history.');
	const events: LocalEvent[] = [];
	let size = 0;
	const start = Math.max(0, after + 1 - (snapshot.events[0]?.id ?? 1));
	for (const event of snapshot.events.slice(start, start + 20)) {
		const bytes = Buffer.byteLength(JSON.stringify(event));
		if (size + bytes > 28000) break;
		events.push(event);
		size += bytes;
	}
	return {
		events,
		nextCursor: events.at(-1)?.id ?? after,
		more: after + events.length < through,
	};
}
