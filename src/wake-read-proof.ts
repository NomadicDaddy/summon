import { join } from 'node:path';

import type { WakeTarget } from './wake-part.ts';

import { checkpointHash, parseCheckpointState } from './checkpoint-package-model.ts';
import { checkpointStatePath } from './checkpoint-package-store.ts';
import { optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { statePath } from './mail-read.ts';
import { runtimePath } from './mail-session.ts';
import { retainedText } from './retained-files.ts';
import { localCursorPath, roomCursor } from './room-cursor.ts';
import { optionalTelegramConfig } from './telegram-api.ts';
import { roomCursorPath } from './telegram-live.ts';

/** Whether a hold was read as it stands now, from one look at the checkpoint for all of them. */
export async function readHolds(name: string): Promise<(key: string) => boolean> {
	const { seenHolds } = parseCheckpointState(await optionalText(checkpointStatePath(name)));
	return (key) => {
		const [, id, fingerprint] = key.split(':');
		return !!id && !!fingerprint && seenHolds[id] === fingerprint;
	};
}

/** Complete source read coverage only. Neither provider submission nor status inspection is a read. */
export async function wakeTargetRead(
	name: string,
	nonce: string,
	target: WakeTarget,
): Promise<boolean> {
	ownMailbox(name);
	if (target.source === 'readiness')
		return (await optionalText(join(runtimePath(name), `${nonce}.ready`))) === nonce;
	if (target.source === 'room')
		return roomCursor((await optionalText(localCursorPath(name))) ?? '0') >= target.through;
	if (target.source === 'mail')
		return (
			await Promise.all(
				target.ids.map(async (id) => !!(await retainedText(statePath(name, id, 'read')))),
			)
		).every(Boolean);
	if (target.source === 'holds') return target.ids.every(await readHolds(name));
	const config = await optionalTelegramConfig();
	if (!config) return false;
	return (
		checkpointHash([config.botToken.split(':')[0], config.chatId]) === target.key &&
		roomCursor((await optionalText(roomCursorPath(config, name))) ?? '0') >= target.through
	);
}
