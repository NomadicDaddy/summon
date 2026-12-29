import type { WakeTarget } from './wake-part.ts';

import { checkpointHash } from './checkpoint-package-model.ts';
import { ownPosts, teammatePosts, unreadByOthers } from './local-room-unread.ts';
import { cachedLocalEvents } from './local-room.ts';
import { ownHolds } from './mail-attention.ts';
import { optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { responseMailInventory } from './response-watchdog-mail.ts';
import { localCursorPath, roomCursor } from './room-cursor.ts';
import { repliesForOthers } from './room-wake-answers.ts';
import { receivesRoutineRoom } from './room-wake-policy.ts';
import { roomWorkAddresses } from './room-wake.ts';
import { optionalTelegramConfig } from './telegram-api.ts';
import { roomCursorPath } from './telegram-live.ts';
import { roomEvents } from './telegram-room.ts';
import { readHolds, wakeTargetRead } from './wake-read-proof.ts';

/** Independent inventory: no notice marks, source cursor writes, network calls or input. */
export async function responseInventory(name: string, nonce: string, addressedOnly = false) {
	ownMailbox(name);
	const targets: WakeTarget[] = [];
	const failures: string[] = [];
	const routine =
		!addressedOnly &&
		(await receivesRoutineRoom(name).catch(() => {
			failures.push('room-policy');
			return false;
		}));
	const collect = async (source: string, read: () => Promise<WakeTarget[]>) => {
		try {
			for (const target of await read())
				if (
					['mail', 'holds', 'room', 'telegram'].includes(source) ||
					!(await wakeTargetRead(name, nonce, target))
				)
					targets.push(target);
		} catch {
			failures.push(source);
		}
	};
	await collect('readiness', () =>
		Promise.resolve([{ source: 'readiness', key: nonce, through: 0, ids: [] }]),
	);
	await collect('mail', async () => {
		const inventory = await responseMailInventory(name);
		if (inventory.failed) failures.push('mail');
		return inventory.targets;
	});
	await collect('holds', async () => {
		const decided = (await ownHolds(name)).filter((hold) => hold.decision !== 'pending');
		if (!decided.length) return [];
		const isRead = await readHolds(name);
		return decided
			.map((hold) => `hold:${hold.id}:${checkpointHash(hold)}`)
			.filter((key) => !isRead(key))
			.map((key) => ({ source: 'holds', key: 'decisions', through: 0, ids: [key] }));
	});
	await collect('room', async () => {
		const events = await cachedLocalEvents();
		const read = roomCursor((await optionalText(localCursorPath(name))) ?? '0');
		const own = ownPosts(events, name);
		const unread = unreadByOthers(events, name, read);
		// No notice goes out for these, so none is awaited.
		const others = await repliesForOthers(name, unread, own, teammatePosts(events));
		// Each eligible bound keeps its own age when newer traffic arrives.
		return unread
			.filter(
				(event) => (routine && !others.has(event)) || roomWorkAddresses(event, name, own),
			)
			.map((event) => ({ source: 'room', key: 'local', through: event.id, ids: [] }));
	});
	await collect('telegram', async () => {
		const config = await optionalTelegramConfig();
		if (!config) return [];
		const read = roomCursor((await optionalText(roomCursorPath(config, name))) ?? '0');
		const key = checkpointHash([config.botToken.split(':')[0], config.chatId]);
		const events = await roomEvents(config);
		const byTeammates = events.filter((event) => event.sender.kind === 'agent');
		const ids = (posts: typeof events) => new Set(posts.map((event) => event.messageId));
		const own = ids(byTeammates.filter((event) => event.sender.id === name));
		const unread = events.filter(
			(event) =>
				event.sequence > read &&
				!(event.sender.kind === 'agent' && event.sender.id === name),
		);
		const others = await repliesForOthers(name, unread, own, ids(byTeammates));
		return unread
			.filter(
				(event) => (routine && !others.has(event)) || roomWorkAddresses(event, name, own),
			)
			.map((event) => ({ source: 'telegram', key, through: event.sequence, ids: [] }));
	});
	if (targets.length > 10000) throw new Error('Response inventory exceeds its storage bound.');
	return { targets, failures: [...new Set(failures)] };
}
