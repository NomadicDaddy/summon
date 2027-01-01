import type { WakeTarget } from './wake-part.ts';

import { parseCheckpointState } from './checkpoint-package-model.ts';
import { checkpointStatePath, loadCheckpointPackage } from './checkpoint-package-store.ts';
import { optionalText } from './mail-files.ts';

/**
 * Whether the teammate has opened the batch that holds this work without confirming all of it. Then
 * the notice has arrived, and only a receipt is missing.
 * @returns One sentence for the project manager, or undefined when no open batch holds the work.
 */
export async function openCheckpointWith(
	name: string,
	target: WakeTarget,
): Promise<string | undefined> {
	if (target.source !== 'room' && target.source !== 'mail') return undefined;
	const state = parseCheckpointState(await optionalText(checkpointStatePath(name)));
	// Without an open batch, loading would write the state, and the lock for that isn't held here.
	if (!state.current) return undefined;
	const packet = await loadCheckpointPackage(name, state);
	if (!packet) return undefined;
	const holds =
		target.source === 'room'
			? packet.sources.room.through >= target.through
			: target.ids.some((id) =>
					packet.items.some((item) => item.source === 'mail' && item.id === id),
				);
	if (!holds) return undefined;
	const page = Math.min(state.current.page + 1, packet.pages.length);
	return `${name} opened the batch with this work at ${packet.createdAt} and hasn't passed back the receipt of page ${page} of ${packet.pages.length}, so it still counts as unread. Ask ${name} to run summon --checkpoint until it reports no change.`;
}
