import { dirname, join } from 'node:path';

import { localRoomPath } from './local-room.ts';
import { runtimePath } from './mail-session.ts';
import { mailboxPath } from './mailbox.ts';
import { operatorViewing } from './operator-view.ts';
import { slotGrantFile } from './slot-grant.ts';
import { storageRoot } from './store.ts';
import { optionalTelegramConfig } from './telegram-api.ts';
import { roomRoot } from './telegram-room.ts';

export interface ReceiverWatchSource {
	directory: string;
	accept: (file: string | null) => boolean;
	/** For a file that is about every seat: whether an accepted change concerns this one. */
	concerns?: () => Promise<boolean>;
}

/** The view's lease is renewed every 2 seconds, so only a new answer for this seat counts. */
function viewChanged(name: string): () => Promise<boolean> {
	let last: Promise<boolean | undefined> = Promise.resolve(undefined);
	return async () => {
		const before = last;
		last = before.then(() => operatorViewing(name)).catch(() => undefined);
		const viewing = await last;
		return viewing === undefined || viewing !== (await before);
	};
}

/** Only durable input files may trigger a cycle; the receiver's own status writes are excluded. */
export async function receiverWatchSources(name: string): Promise<ReceiverWatchSource[]> {
	const root = storageRoot();
	const mailbox = mailboxPath(name);
	const sources: ReceiverWatchSource[] = [
		{ directory: join(mailbox, 'inbox'), accept: (file) => !file || file.endsWith('.md') },
		{ directory: join(mailbox, 'holds'), accept: (file) => !file || file.endsWith('.json') },
		{ directory: dirname(localRoomPath()), accept: (file) => !file || file.endsWith('.json') },
		{ directory: join(root, 'attention'), accept: (file) => !file || file.endsWith('.ref') },
		{
			directory: runtimePath(name),
			accept: (file) =>
				!file ||
				file.endsWith('.ready') ||
				file.endsWith('.cursor') ||
				file.endsWith('.claude-turn') ||
				file.endsWith('.grok-turn') ||
				file.endsWith('.kilo-turn') ||
				file === 'activity.json' ||
				file === slotGrantFile ||
				file === 'wake-delivery-unresolved.json' ||
				file === 'head-down.json',
		},
		{
			directory: join(root, 'communications'),
			accept: (file) => !file || file === 'state.json',
		},
		{
			directory: join(root, 'runtime', 'team-window'),
			accept: (file) => !file || file === 'operator-view.json',
			concerns: viewChanged(name),
		},
		{ directory: join(root, 'settings'), accept: (file) => !file || file === 'room-wake.json' },
		{
			directory: join(root, 'integrations'),
			accept: (file) => !file || file === 'telegram.json',
		},
		{ directory: root, accept: (file) => !file || file === `${name}.json` },
	];
	try {
		const config = await optionalTelegramConfig();
		if (config) {
			sources.push({
				directory: roomRoot(config),
				accept: (file) => !file || file === 'events.json',
			});
		}
	} catch {
		// The coordinator reports the invalid integration; local watches still start.
	}
	return sources;
}
