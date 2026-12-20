import { join } from 'node:path';

import type { LocalEvent } from './local-room.ts';

import { readActivity } from './agent-activity.ts';
import { readBoard } from './board.ts';
import { catchUpPending } from './checkpoint-skip-progress.ts';
import { cachedLocalEvents } from './local-room.ts';
import { ownHolds } from './mail-attention.ts';
import { optionalText } from './mail-files.ts';
import { header, statePath } from './mail-read.ts';
import { mailboxPath, pendingMessages } from './mailbox.ts';
import { retainedFileNames, retainedText } from './retained-files.ts';
import { localCursorPath, roomCursor } from './room-cursor.ts';
import { roomWorkAddresses } from './room-wake.ts';
import { scheduledRestReason } from './schedule-summary.ts';
import { restSchedules } from './schedules.ts';

export interface RestEvidenceTiming {
	boardMs?: number;
	roomMs?: number;
	roomReads?: number;
	mailMs?: number;
	headerMs?: number;
	headerReads?: number;
	activityMs?: number;
	scheduleMs?: number;
	catchUpMs?: number;
}

export type RestRoomRead = typeof cachedLocalEvents;

const authorsByHistory = new WeakMap<readonly LocalEvent[], ReadonlyMap<number, string>>();

function firstAddressed(
	history: readonly LocalEvent[],
	after: number,
	name: string,
	stopped: boolean,
): LocalEvent | undefined {
	if (!history.length || (history.at(-1)?.id ?? 0) <= after) return;
	let authors = authorsByHistory.get(history);
	if (!authors) {
		const index = new Map<number, string>();
		for (const { id, sender } of history) if (sender.kind === 'agent') index.set(id, sender.id);
		authors = index;
		authorsByHistory.set(history, authors);
	}
	// A retained Room history may have gaps in its stable IDs.
	let low = 0;
	let high = history.length;
	while (low < high) {
		const middle = low + Math.floor((high - low) / 2);
		if ((history[middle]?.id ?? 0) <= after) low = middle + 1;
		else high = middle;
	}
	const lookup = authors;
	const own = { has: (id: number) => lookup.get(id) === name };
	for (let index = low; index < history.length; index++) {
		const event = history[index];
		if (
			event &&
			!(event.sender.kind === 'agent' && event.sender.id === name) &&
			roomWorkAddresses(event, name, own, stopped)
		)
			return event;
	}
	return undefined;
}

const READ_MARKER_BATCH = 32;
const validatedReadMarkers = new Map<string, Set<string>>();

async function readMarkers(name: string): Promise<{ present: Set<string>; valid: Set<string> }> {
	const directory = join(mailboxPath(name), 'delivery');
	const entries = await retainedFileNames(directory);
	const present = new Set(entries.filter((entry) => entry.endsWith('.read')));
	const valid = validatedReadMarkers.get(directory) ?? new Set<string>();
	for (const id of valid) if (!present.has(`${id}.read`)) valid.delete(id);
	validatedReadMarkers.set(directory, valid);
	return { present, valid };
}

/**
 * Why `name` cannot rest now, or '' when it can.
 * @param since Room id the addressed-message check starts after; the read cursor when omitted.
 * @param idleIsSetNext The explicit command settles idle or preserves the existing human wait
 *   only after every other reason passes, so a refusal leaves the status untouched.
 * @param waitingActivity Exact human-wait snapshot bound to an existing explicit confirmation.
 * @param stopped The session is stopped for rest, so an addressed message would start it; only
 *   messages that may start a stopped seat count (addressedToStopped).
 */
export async function restEvidence(
	name: string,
	since?: number,
	idleIsSetNext = false,
	waitingActivity?: string,
	stopped = false,
	waitingScheduleIds?: string[],
	timing?: RestEvidenceTiming,
	readRoom?: RestRoomRead,
) {
	let started = timing ? performance.now() : 0;
	const mark = (
		stage: Exclude<keyof RestEvidenceTiming, 'headerReads' | 'headerMs' | 'roomReads'>,
	): void => {
		if (!timing) return;
		const now = performance.now();
		timing[stage] = (timing[stage] ?? 0) + Math.round(now - started);
		started = now;
	};
	const cards = (await readBoard()).items.filter((item) => item.owner === name && !item.archived);
	const board = JSON.stringify({
		cards: cards.map((item) => [item.id, item.revision]),
		decisions: (await ownHolds(name)).map((hold) => [hold.id, hold.decision]),
	});
	mark('boardMs');
	if (timing && !readRoom) timing.roomReads = (timing.roomReads ?? 0) + 1;
	const history = await (readRoom ?? cachedLocalEvents)();
	const after = since ?? roomCursor((await optionalText(localCursorPath(name))) ?? '0');
	const addressed = firstAddressed(history, after, name, stopped);
	mark('roomMs');
	let headerMs = 0;
	let headerReads = 0;
	let mail = false;
	const pending = await pendingMessages(name);
	const markers = await readMarkers(name);
	for (let offset = 0; offset < pending.length && !mail; offset += READ_MARKER_BATCH) {
		// Directory membership handles established coverage. Validate each newly seen marker's
		// content once so an empty or malformed marker never grants read coverage.
		const coverage = await Promise.all(
			pending.slice(offset, offset + READ_MARKER_BATCH).map(async (file) => {
				const id = file.slice(0, -3);
				if (!markers.present.has(`${id}.read`)) return { id, read: false };
				if (markers.valid.has(id)) return { id, read: true };
				const read = !!(await retainedText(statePath(name, id, 'read')));
				if (read) markers.valid.add(id);
				return { id, read };
			}),
		);
		for (const { id, read } of coverage) {
			if (read) continue;
			// These are protocol bookkeeping, retained for the next ordinary read, not new work.
			const headerStarted = timing ? performance.now() : 0;
			const item = await header(name, id);
			if (timing) {
				headerMs += performance.now() - headerStarted;
				headerReads++;
			}
			if (
				['receipt', 'confirmation', 'rest-ready'].includes(item.kind) ||
				item.noticeStatus === 'obsolete'
			)
				continue;
			mail = true;
			break;
		}
	}
	mark('mailMs');
	if (timing) {
		timing.headerMs = Math.round(headerMs);
		timing.headerReads = headerReads;
	}
	const activity = await readActivity(name);
	mark('activityMs');
	const activityPermitsRest =
		waitingActivity === undefined
			? activity?.state === 'idle'
			: activity?.state === 'needs-user' && JSON.stringify(activity) === waitingActivity;
	const schedules = await restSchedules();
	const now = Date.now();
	const dueScheduleIds = schedules.schedules
		.filter((item) => item.owner === name && item.enabled && item.nextDueAt <= now)
		.map((item) => item.id);
	const humanWait =
		activity?.state === 'needs-user' &&
		(waitingActivity === undefined ? idleIsSetNext : activityPermitsRest);
	const scheduled = scheduledRestReason(
		schedules,
		name,
		now,
		humanWait
			? (item) =>
					waitingActivity === undefined
						? item.deferred?.reason === 'owner-needs-user'
						: (waitingScheduleIds?.includes(item.id) ?? false)
			: undefined,
	);
	mark('scheduleMs');
	const catchUp = await catchUpPending(name);
	mark('catchUpMs');
	const reason = catchUp
		? 'An explicit checkpoint catch-up is incomplete; resume it before confirming rest'
		: !activityPermitsRest && !idleIsSetNext
			? 'Activity is not idle'
			: cards.some((item) => item.state === 'doing')
				? 'Doing cards need attention'
				: mail
					? 'Unread mail needs attention'
					: scheduled
						? scheduled
						: addressed
							? `Room message #${addressed.id} after acknowledged cursor #${after} addresses you. Read summon --checkpoint, then pass each receipt only after reading its batch`
							: '';
	return {
		board,
		through: history.at(-1)?.id ?? 0,
		reason,
		nonce: activity?.nonce,
		// The exact activity this verdict was based on, so a caller can refuse to act on it once a
		// newer status has been written.
		activitySnapshot: activity === undefined ? undefined : JSON.stringify(activity),
		// Bind only the due schedules present at confirmation. A newly due schedule wakes the seat.
		dueScheduleIds: humanWait ? dueScheduleIds : undefined,
	};
}
