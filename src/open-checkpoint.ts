import type { WakeTarget } from './wake-part.ts';

import { parseCheckpointState } from './checkpoint-package-model.ts';
import { checkpointStatePath, loadCheckpointPackage } from './checkpoint-package-store.ts';
import { optionalText } from './mail-files.ts';

/**
 * Where the teammate stands with this work when its open checkpoint holds it. That proves the work
 * was fetched, not that anybody has read it.
 * @returns Two sentences for the project manager, or undefined when no open batch holds the work.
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
	const ids = target.source === 'room' ? [String(target.through)] : target.ids;
	const item = packet?.items.find(
		({ id, source }) => source === target.source && ids.includes(id),
	);
	if (!packet || !item) return undefined;
	const pages = packet.pages.length;
	const missing =
		state.current.page < pages
			? `the receipt of page ${state.current.page + 1}`
			: 'the final receipt, after all pages';
	return `${name} fetched this work with summon --checkpoint at ${packet.createdAt}, on page ${item.lastPage + 1} of ${pages}. Still missing is ${missing}, so it counts as unread. Ask ${name} to run summon --checkpoint until it reports no change.`;
}
