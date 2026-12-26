import { stat } from 'node:fs/promises';

import type { CheckpointPackage } from './checkpoint-package-model.ts';
import type { RoomWakeDecision } from './wake-decision.ts';
import type { WakePart } from './wake-part.ts';

import { readActivity } from './agent-activity.ts';
import { CHECKPOINT_NOTICE_INSTRUCTION } from './checkpoint-work.ts';
import { cachedLocalEvents } from './local-room.ts';
import { optionalText } from './mail-files.ts';
import { currentRoomRequest } from './room-current-request.ts';
import { localCursorPath, roomCursor } from './room-cursor.ts';
import { holdBound, localNotice, noticePath, updateNotice } from './room-notice-state.ts';
import { receivesRoutineRoom } from './room-wake-policy.ts';
import {
	operatorPost,
	type RoomWakeBatch,
	roomWakeCauses,
	roomWakeDeadline,
	roomWakeDue,
	trackRoomWakeBatch,
	WAKE_CAUSE_LIMIT,
	wakeCauseText,
} from './room-wake.ts';
import { activeWakeReadBoundary, wakeRoomReadThrough } from './wake-read-boundary.ts';

const batches = new Map<string, RoomWakeBatch>();
const coalescingStallMs = 10 * 60_000;

export function nextLocalRoomWakeAt(now = Date.now()): number | undefined {
	const future = [...batches.values()]
		.map((batch) => roomWakeDeadline(batch))
		.filter((at) => at > now);
	return future.length ? Math.min(...future) : undefined;
}

/** An inspection of the same launch's held bounds. A checkpoint is a supported drain, not a retry. */
export async function codexRoomCoalescing(name: string, nonce: string) {
	const notice = await localNotice(noticePath(name, nonce));
	if (notice.state !== 'queued' || notice.waitingFrom === undefined) return null;
	// A replacement receiver can ignore an older frozen package. The committed cursor
	// is the coverage proof that applies to every receiver of this launch.
	if ((await wakeRoomReadThrough(name)) >= holdBound(notice)) return null;
	return {
		queuedThrough: notice.through,
		waitingFrom: notice.waitingFrom,
		recovery: 'summon --checkpoint [receipt]',
	};
}

async function roomWakeCandidates(name: string, after: number) {
	const history = await cachedLocalEvents();
	const unread = history.filter(
		(event) =>
			event.id > after &&
			event.source === 'local' &&
			!(event.sender.kind === 'agent' && event.sender.id === name),
	);
	const through = unread.at(-1)?.id;
	if (through === undefined) return;
	const ownIds = new Set(
		history
			.filter((event) => event.sender.kind === 'agent' && event.sender.id === name)
			.map((event) => event.id),
	);
	return { through, causes: roomWakeCauses(name, unread, ownIds) };
}

/** Fresh watchdog evidence, including when it runs before the Room collector marks the wait. */
export async function codexRoomRecovery(name: string, nonce: string, receiverStartedAt: number) {
	const notice = await localNotice(noticePath(name, nonce));
	if (notice.state !== 'queued') return;
	const packet = await activeWakeReadBoundary(name, receiverStartedAt);
	const committed = await wakeRoomReadThrough(name);
	if (committed >= holdBound(notice) || (packet?.sources.room.through ?? 0) >= notice.through)
		return;
	const first = (await roomWakeCandidates(name, committed))?.causes[0];
	if (!first) return;
	// The checkpoint or a replacement submission may have settled while reading the history.
	const current = await localNotice(noticePath(name, nonce));
	if (
		current.state !== 'queued' ||
		current.through !== notice.through ||
		current.submission !== notice.submission ||
		(await wakeRoomReadThrough(name)) !== committed ||
		committed >= holdBound(current) ||
		((await activeWakeReadBoundary(name, receiverStartedAt))?.sources.room.through ?? 0) >=
			notice.through ||
		(await readActivity(name))?.nonce !== nonce
	)
		return;
	return { queuedThrough: notice.through, waitingFrom: first.id };
}

/**
 * `coalesceQueued` is for a receiver whose provider queues submitted input and cannot withdraw it
 * (Codex, #24276). A notice already submitted there says to checkpoint, which reads everything after
 * it, so further Room notices wait for coverage. An overdue hold with addressed work
 * exposes a checkpoint recovery path without treating provider idle as queue evidence.
 */
export async function prepareLocalRoomNotice(
	name: string,
	nonce: string,
	packet?: CheckpointPackage,
	coalesceQueued = false,
	admissionPacket?: () => Promise<CheckpointPackage | undefined>,
	onDecision?: (decision: RoomWakeDecision) => void,
): Promise<WakePart | undefined> {
	const path = noticePath(name, nonce);
	const read = roomCursor((await optionalText(localCursorPath(name))) ?? '0');
	const previous = await localNotice(path);
	const notified = previous.state === 'deferred' ? 0 : previous.through;
	if (![read, notified].every((value) => Number.isSafeInteger(value) && value >= 0))
		throw new Error('Invalid room notification cursor.');
	const covered = packet?.sources.room.through ?? 0;
	const explain = (result: RoomWakeDecision['result'], deadline?: number): void =>
		onDecision?.({
			result,
			committed: read,
			advertised: previous.through,
			holdThrough: holdBound(previous),
			deadline,
		});
	const held =
		coalesceQueued &&
		previous.state === 'queued' &&
		read < holdBound(previous) &&
		covered < previous.through;
	let queuedAt: number | undefined;
	if (held) {
		explain('queued-hold');
		batches.delete(path);
		if (previous.waitingFrom !== undefined) return;
		const now = Date.now();
		// Older accepted markers have no timestamp. Their only write was the accepted mark.
		queuedAt = previous.queuedAt ?? (await stat(path)).mtimeMs;
		if (queuedAt > now) {
			await updateNotice(path, (current) =>
				Promise.resolve(
					JSON.stringify(current) === JSON.stringify(previous)
						? { ...previous, queuedAt: now }
						: undefined,
				),
			);
			return;
		}
		if (now - queuedAt < coalescingStallMs) return;
	}
	const candidates = await roomWakeCandidates(name, Math.max(read, notified, covered));
	if (!candidates) {
		if (!held) explain(covered > Math.max(read, notified) ? 'checkpoint-covered' : 'no-work');
		batches.delete(path);
		return;
	}
	const { through, causes } = candidates;
	if (held) {
		const first = causes[0];
		if (first)
			await updateNotice(path, (current) =>
				Promise.resolve(
					JSON.stringify(current) === JSON.stringify(previous)
						? {
								...previous,
								...(queuedAt !== undefined ? { queuedAt } : {}),
								waitingFrom: first.id,
							}
						: undefined,
				),
			);
		return;
	}
	const unreadGap =
		coalesceQueued &&
		previous.state === 'queued' &&
		holdBound(previous) < previous.through &&
		read < previous.through;
	if (causes.length === 0 && (unreadGap || !(await receivesRoutineRoom(name)))) {
		explain('not-addressed');
		return;
	}
	const batch = trackRoomWakeBatch(batches, path, through, causes.findLast(operatorPost)?.id);
	if (!roomWakeDue(batch)) {
		explain('batching', roomWakeDeadline(batch));
		return;
	}
	explain('eligible');
	batches.delete(path);
	const acknowledged = async (): Promise<boolean> => (await wakeRoomReadThrough(name)) >= through;
	let submission: string | undefined;
	return {
		target: { source: 'room', key: 'local', through, ids: [] },
		...(coalesceQueued
			? {
					admit: async (id: string) => {
						const admitted = await updateNotice(path, async (current) => {
							if (current.state !== 'attempted' || current.through !== through)
								return;
							const active = admissionPacket ? await admissionPacket() : packet;
							if (active && active.sources.room.through >= through) return;
							return {
								...current,
								submission: id,
								holdThrough: Math.min(
									through,
									active?.sources.room.through ?? through,
								),
								...(active ? { packageId: active.id } : {}),
							};
						});
						if (admitted) submission = id;
						return admitted;
					},
				}
			: {}),
		...(causes.length
			? {
					roomCauses: {
						causes: causes.slice(0, WAKE_CAUSE_LIMIT).map(({ id, at }) => ({
							eventId: id,
							eventAt: at,
						})),
						omittedCauses: Math.max(0, causes.length - WAKE_CAUSE_LIMIT),
					},
				}
			: {}),
		text:
			wakeCauseText(
				'room',
				through,
				causes.map((event) => event.id),
			) +
			CHECKPOINT_NOTICE_INSTRUCTION +
			(await currentRoomRequest(name)),
		needed: async () => !(await acknowledged()),
		acknowledged,
		mark: async (state) => {
			const stamp = state === 'queued' && coalesceQueued ? { queuedAt: Date.now() } : {};
			await updateNotice(path, (current) => {
				if (submission && current.submission !== submission) return;
				return state === 'queued' && submission
					? { ...current, state, ...stamp }
					: { through, state, ...stamp };
			});
		},
	};
}
