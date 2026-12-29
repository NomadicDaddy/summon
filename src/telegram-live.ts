import { join } from 'node:path';

import type { CheckpointPackage } from './checkpoint-package-model.ts';
import type { WakePart } from './wake-part.ts';

import { checkpointHash, checkpointTelegramRevision } from './checkpoint-package-model.ts';
import { CHECKPOINT_NOTICE_INSTRUCTION } from './checkpoint-work.ts';
import { atomicWrite, optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { roomCache } from './room-cache.ts';
import { currentRoomRequest } from './room-current-request.ts';
import { roomWakesFor } from './room-wake-answers.ts';
import { receivesRoutineRoom } from './room-wake-policy.ts';
import {
	operatorPost,
	type RoomWakeBatch,
	roomWakeDeadline,
	roomWakeDue,
	trackRoomWakeBatch,
	wakeCauseText,
} from './room-wake.ts';
import {
	optionalTelegramConfig,
	type TelegramConfig,
	TelegramConfigurationChanged,
	withCurrentTelegram,
} from './telegram-api.ts';
import { type RoomEvent, roomEvents, roomRoot } from './telegram-room.ts';
import { syncTelegram } from './telegram-sync.ts';
import { withinTelegramWait } from './telegram-wait.ts';

const cachedEvents = roomCache<RoomEvent[]>();
const batches = new Map<string, RoomWakeBatch>();

export function nextTelegramRoomWakeAt(now = Date.now()): number | undefined {
	const future = [...batches.values()]
		.map((batch) => roomWakeDeadline(batch))
		.filter((at) => at > now);
	return future.length ? Math.min(...future) : undefined;
}

export function roomCursorPath(config: TelegramConfig, name: string): string {
	return join(
		runtimePath(name),
		`telegram-${config.botToken.split(':')[0]}-${config.chatId}.cursor`,
	);
}

function noticePath(config: TelegramConfig, name: string, nonce: string): string {
	if (!/^[a-z0-9-]+$/i.test(nonce)) throw new Error('Invalid launch nonce.');
	return join(
		runtimePath(name),
		`${nonce}-telegram-${config.botToken.split(':')[0]}-${config.chatId}${config.authority ? `-${config.authority.revision}` : ''}.notice`,
	);
}

interface Notice {
	through: number;
	state: 'attempted' | 'queued' | 'failed' | 'deferred';
}

async function notice(config: TelegramConfig, name: string, nonce: string): Promise<Notice> {
	const raw = await optionalText(noticePath(config, name, nonce));
	if (!raw) return { through: 0, state: 'attempted' };
	const value: unknown = JSON.parse(raw);
	if (
		!value ||
		typeof value !== 'object' ||
		!('through' in value) ||
		!Number.isSafeInteger(value.through) ||
		Number(value.through) < 0 ||
		!('state' in value) ||
		!['attempted', 'queued', 'failed', 'deferred'].includes(String(value.state))
	)
		throw new Error('Invalid Telegram notification state.');
	return value as Notice;
}

export async function roomDeliveryStatus(
	config: TelegramConfig,
	name: string,
	nonce: string,
): Promise<string> {
	ownMailbox(name);
	const latest = await notice(config, name, nonce);
	if (!latest.through)
		return 'No room notification attempted in this session; checkpoint reads remain available.';
	const read = roomCursor((await optionalText(roomCursorPath(config, name))) ?? '0');
	if (read >= latest.through)
		return `Room reading acknowledged through notification ${latest.through}; not proof of completed work.`;
	return `Room notification through ${latest.through}: ${latest.state}; reading is unconfirmed. Use summon --telegram read.`;
}

/** A receiver wakes its own active provider; it never starts providers or sends room replies. */
export async function pollWakeTelegram(name: string, onPollSuccess?: () => void): Promise<number> {
	ownMailbox(name);
	const config = await optionalTelegramConfig();
	if (config)
		return syncTelegram(config, false, 2000, false, onPollSuccess).catch((error: unknown) => {
			if (error instanceof TelegramConfigurationChanged) return 0;
			throw error;
		});
	return 0;
}

/** This launch's view of Telegram, shared by its background poll and its wakes. */
export interface TelegramPollState {
	/** Telegram has answered since the last failure; a check left out or cut short is no answer. */
	answered: boolean;
	failed: boolean;
}

export function telegramAnswered(state: TelegramPollState): void {
	state.answered = true;
	state.failed = false;
}

export function telegramFailed(state: TelegramPollState): void {
	state.answered = false;
	state.failed = true;
}

/**
 * The same check for a wake, which waits for Telegram only so long. Several things leave it out
 * without a word, so only the callback says that Telegram has answered.
 * @returns whether Telegram is in use
 */
export async function refreshWakeTelegram(
	name: string,
	onPollSuccess: () => void,
): Promise<boolean> {
	ownMailbox(name);
	const config = await optionalTelegramConfig();
	if (!config) return false;
	try {
		await withinTelegramWait(config, (limit) =>
			syncTelegram(config, false, 2000, false, onPollSuccess, undefined, limit),
		);
	} catch (error: unknown) {
		if (!(error instanceof TelegramConfigurationChanged)) throw error;
	}
	return true;
}

export async function prepareTelegramNotice(
	name: string,
	nonce: string,
	packet?: CheckpointPackage,
): Promise<WakePart | undefined> {
	ownMailbox(name);
	const config = await optionalTelegramConfig();
	if (!config) return;
	const key = checkpointHash([config.botToken.split(':')[0], config.chatId]);
	const previous = await notice(config, name, nonce);
	const read = roomCursor((await optionalText(roomCursorPath(config, name))) ?? '0');
	if (!Number.isSafeInteger(read) || read < 0) throw new Error('Invalid Telegram read cursor.');
	const notified = previous.state === 'deferred' ? 0 : previous.through;
	const history = await cachedEvents(join(roomRoot(config), 'events.json'), () =>
		roomEvents(config),
	);
	const source = packet?.sources.telegram;
	const revision = packet && checkpointTelegramRevision(packet);
	const covered =
		source?.key === key && (revision === undefined || revision === config.authority?.revision)
			? source.through
			: 0;
	const unread = history.filter(
		(event) =>
			event.sequence > Math.max(read, notified, covered) &&
			!(event.sender.kind === 'agent' && event.sender.id === name),
	);
	const through = unread.at(-1)?.sequence;
	const path = noticePath(config, name, nonce);
	if (through === undefined) {
		batches.delete(path);
		return;
	}
	const byTeammates = history.filter((event) => event.sender.kind === 'agent');
	const ids = (events: typeof history) => new Set(events.map((event) => event.messageId));
	const { causes: addressed, onlyForOthers } = await roomWakesFor(
		name,
		unread,
		ids(byTeammates.filter((event) => event.sender.id === name)),
		ids(byTeammates),
	);
	const causes = addressed.map((event) => event.sequence);
	if (causes.length === 0 && (onlyForOthers || !(await receivesRoutineRoom(name)))) return;
	const batch = trackRoomWakeBatch(
		batches,
		path,
		through,
		addressed.findLast(operatorPost)?.sequence,
	);
	if (!roomWakeDue(batch)) return;
	batches.delete(path);
	const acknowledged = async (): Promise<boolean> =>
		roomCursor((await optionalText(roomCursorPath(config, name))) ?? '0') >= through;
	return {
		target: { source: 'telegram', key, through, ids: [] },
		text:
			wakeCauseText('Telegram', through, causes) +
			CHECKPOINT_NOTICE_INSTRUCTION +
			(await currentRoomRequest(name)),
		needed: async () => {
			const current = await optionalTelegramConfig();
			return (
				current !== undefined &&
				current.authority?.revision === config.authority?.revision &&
				!(await acknowledged())
			);
		},
		acknowledged,
		mark: async (state) => {
			await withCurrentTelegram(config, () =>
				atomicWrite(path, JSON.stringify({ through, state })),
			).catch((error: unknown) => {
				if (!(error instanceof TelegramConfigurationChanged)) throw error;
			});
		},
	};
}
import { roomCursor } from './room-cursor.ts';
