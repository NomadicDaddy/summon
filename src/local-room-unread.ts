import type { LocalEvent } from './local-room.ts';

const authorsByHistory = new WeakMap<readonly LocalEvent[], ReadonlyMap<number, string>>();

/** Who wrote which post. One index serves every teammate until the history changes. */
function postAuthors(history: readonly LocalEvent[]): ReadonlyMap<number, string> {
	let authors = authorsByHistory.get(history);
	if (!authors) {
		const index = new Map<number, string>();
		for (const { id, sender } of history) if (sender.kind === 'agent') index.set(id, sender.id);
		authors = index;
		authorsByHistory.set(history, authors);
	}
	return authors;
}

/** The posts `name` wrote. */
export function ownPosts(
	history: readonly LocalEvent[],
	name: string,
): Pick<ReadonlySet<number>, 'has'> {
	const authors = postAuthors(history);
	return { has: (id) => authors.get(id) === name };
}

/** The posts any teammate wrote. */
export function teammatePosts(history: readonly LocalEvent[]): Pick<ReadonlySet<number>, 'has'> {
	return postAuthors(history);
}

/** Where the posts after `after` begin. A retained Room history may have gaps in its stable IDs. */
export function firstAfter(history: readonly LocalEvent[], after: number): number {
	let low = 0;
	let high = history.length;
	while (low < high) {
		const middle = low + Math.floor((high - low) / 2);
		if ((history[middle]?.id ?? 0) <= after) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** Local posts by others after the read cursor, without walking what was read long ago. */
export function unreadByOthers(
	history: readonly LocalEvent[],
	name: string,
	after: number,
): LocalEvent[] {
	return history
		.slice(firstAfter(history, after))
		.filter(
			(event) =>
				event.source === 'local' &&
				!(event.sender.kind === 'agent' && event.sender.id === name),
		);
}
