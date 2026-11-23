// The operator's Room bookmarks for one team (record room-message-bookmarks, Phillip #63854 and
// #63998). They are private Window state under their own key, room-bookmarks:<team>, beside the
// Room place's room-read-place:<team> and never inside it, so a read-through or left-off save
// cannot erase them. Each write reads the key afresh and writes that key alone. A saved value that
// does not parse or validate is an error for the caller to show; it is never replaced with an
// empty list.

import { roomTeamName } from './room-read-place.ts';

export const BOOKMARK_LIMIT = 200;

export interface RoomBookmark {
	id: number;
	at: string;
}

type BookmarkStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** A refusal the operator should read as it stands: the reason is the message. */
export class BookmarkRefused extends Error {}

const invalid = (): Error => new Error('Saved Room bookmarks are invalid.');

const validId = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function roomBookmarksKey(team: string | undefined): string {
	return `room-bookmarks:${roomTeamName(team)}`;
}

export function parseBookmarks(raw: string | null): RoomBookmark[] {
	if (raw === null) return [];
	const value: unknown = JSON.parse(raw);
	if (!Array.isArray(value) || value.length > BOOKMARK_LIMIT) throw invalid();
	const seen = new Set<number>();
	return value.map((entry: unknown) => {
		if (!entry || typeof entry !== 'object') throw invalid();
		const { at, id } = entry as Record<string, unknown>;
		if (!validId(id) || seen.has(id) || typeof at !== 'string' || Number.isNaN(Date.parse(at)))
			throw invalid();
		seen.add(id);
		return { id, at };
	});
}

/** Newest first, as the Bookmarks pane lists them; equal times fall back to the later message. */
export function newestFirst(list: readonly RoomBookmark[]): RoomBookmark[] {
	return [...list].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id);
}

function write(storage: BookmarkStorage, team: string | undefined, list: RoomBookmark[]): void {
	try {
		storage.setItem(roomBookmarksKey(team), JSON.stringify(list));
	} catch (cause: unknown) {
		if (cause instanceof DOMException && cause.name === 'QuotaExceededError')
			throw new BookmarkRefused(
				"The Team Window's storage is full, so the bookmark was not saved. Nothing saved was removed.",
			);
		throw cause;
	}
}

export function addBookmark(
	storage: BookmarkStorage,
	team: string | undefined,
	id: number,
	at: string,
): RoomBookmark[] {
	if (!validId(id)) throw new Error(`Invalid Room message #${String(id)}.`);
	const list = parseBookmarks(storage.getItem(roomBookmarksKey(team)));
	if (list.some((entry) => entry.id === id)) return list;
	if (list.length >= BOOKMARK_LIMIT)
		throw new BookmarkRefused(
			`This team already has ${BOOKMARK_LIMIT} bookmarks, the most it keeps. Remove one first.`,
		);
	const next = [...list, { id, at }];
	write(storage, team, next);
	return next;
}

export function removeBookmark(
	storage: BookmarkStorage,
	team: string | undefined,
	id: number,
): RoomBookmark[] {
	const list = parseBookmarks(storage.getItem(roomBookmarksKey(team)));
	const next = list.filter((entry) => entry.id !== id);
	if (next.length !== list.length) write(storage, team, next);
	return next;
}
