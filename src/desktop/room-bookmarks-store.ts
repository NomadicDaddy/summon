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
	automatic?: true;
}

type BookmarkStorage = Pick<Storage, 'getItem' | 'setItem'>;
export const AUTOMATIC_BOOKMARK_LIMIT = 200;
export const bookmarkTriggers = ['mentions', 'replies', 'sent'] as const;
export type BookmarkTrigger = (typeof bookmarkTriggers)[number];
export type BookmarkRules = Record<BookmarkTrigger, number | null>;
export interface AutomaticBookmarks {
	through: number;
	startedAfter: BookmarkRules;
}

interface BookmarkState {
	bookmarks: RoomBookmark[];
	automatic?: AutomaticBookmarks;
}

/** A refusal the operator should read as it stands: the reason is the message. */
export class BookmarkRefused extends Error {}

const invalid = (): Error => new Error('Saved Room bookmarks are invalid.');

const validId = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function roomBookmarksKey(team: string | undefined): string {
	return `room-bookmarks:${roomTeamName(team)}`;
}

function parseList(value: unknown): RoomBookmark[] {
	if (!Array.isArray(value) || value.length > BOOKMARK_LIMIT + AUTOMATIC_BOOKMARK_LIMIT)
		throw invalid();
	const seen = new Set<number>();
	const list = value.map((entry: unknown): RoomBookmark => {
		if (!entry || typeof entry !== 'object') throw invalid();
		const { at, id, automatic } = entry as Record<string, unknown>;
		if (
			!validId(id) ||
			seen.has(id) ||
			typeof at !== 'string' ||
			Number.isNaN(Date.parse(at)) ||
			(automatic !== undefined && automatic !== true)
		)
			throw invalid();
		seen.add(id);
		return automatic ? { id, at, automatic } : { id, at };
	});
	const manual = list.filter((entry) => !entry.automatic).length;
	if (manual > BOOKMARK_LIMIT || list.length - manual > AUTOMATIC_BOOKMARK_LIMIT) throw invalid();
	return list;
}

const validCursor = (value: unknown): value is number => value === 0 || validId(value);
const validStart = (value: unknown): value is number | null => value === null || validCursor(value);

function parseState(raw: string | null): BookmarkState {
	if (raw === null) return { bookmarks: [] };
	const value: unknown = JSON.parse(raw);
	if (Array.isArray(value)) return { bookmarks: parseList(value) };
	if (!value || typeof value !== 'object') throw invalid();
	const { bookmarks, automatic } = value as Record<string, unknown>;
	if (!automatic || typeof automatic !== 'object') throw invalid();
	const { through, startedAfter } = automatic as Record<string, unknown>;
	if (!validCursor(through) || !startedAfter || typeof startedAfter !== 'object') throw invalid();
	const { mentions, replies, sent } = startedAfter as Record<string, unknown>;
	if (!validStart(mentions) || !validStart(replies) || !validStart(sent)) throw invalid();
	return {
		bookmarks: parseList(bookmarks),
		automatic: { through, startedAfter: { mentions, replies, sent } },
	};
}

export function parseBookmarks(raw: string | null): RoomBookmark[] {
	return parseState(raw).bookmarks;
}

export function automaticBookmarks(
	storage: BookmarkStorage,
	team: string | undefined,
): AutomaticBookmarks {
	return (
		parseState(storage.getItem(roomBookmarksKey(team))).automatic ?? {
			through: 0,
			startedAfter: { mentions: null, replies: null, sent: null },
		}
	);
}

/** Newest first, as the Bookmarks pane lists them; equal times fall back to the later message. */
export function newestFirst(list: readonly RoomBookmark[]): RoomBookmark[] {
	return [...list].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id);
}

function write(storage: BookmarkStorage, team: string | undefined, state: BookmarkState): void {
	try {
		storage.setItem(
			roomBookmarksKey(team),
			JSON.stringify(state.automatic ? state : state.bookmarks),
		);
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
	const state = parseState(storage.getItem(roomBookmarksKey(team)));
	const list = state.bookmarks;
	if (list.some((entry) => entry.id === id && !entry.automatic)) return list;
	if (list.filter((entry) => !entry.automatic).length >= BOOKMARK_LIMIT)
		throw new BookmarkRefused(
			`This team already has ${BOOKMARK_LIMIT} bookmarks, the most it keeps. Remove one first.`,
		);
	const next = [...list.filter((entry) => entry.id !== id), { id, at }];
	write(storage, team, { ...state, bookmarks: next });
	return next;
}

export function removeBookmark(
	storage: BookmarkStorage,
	team: string | undefined,
	id: number,
): RoomBookmark[] {
	const state = parseState(storage.getItem(roomBookmarksKey(team)));
	const list = state.bookmarks;
	const next = list.filter((entry) => entry.id !== id);
	if (next.length !== list.length) write(storage, team, { ...state, bookmarks: next });
	return next;
}

export function setBookmarkRule(
	storage: BookmarkStorage,
	team: string | undefined,
	rule: BookmarkTrigger,
	start: number | null,
): void {
	const state = parseState(storage.getItem(roomBookmarksKey(team)));
	const { through, startedAfter } = automaticBookmarks(storage, team);
	if (startedAfter[rule] === start) return;
	const first = bookmarkTriggers.every((trigger) => startedAfter[trigger] === null);
	write(storage, team, {
		...state,
		automatic: {
			through: first && start !== null ? start : through,
			startedAfter: { ...startedAfter, [rule]: start },
		},
	});
}

export function saveAutomaticBookmarks(
	storage: BookmarkStorage,
	team: string | undefined,
	expected: AutomaticBookmarks,
	through: number,
	entries: readonly Pick<RoomBookmark, 'id' | 'at'>[],
): RoomBookmark[] | null {
	const state = parseState(storage.getItem(roomBookmarksKey(team)));
	if (
		!state.automatic ||
		state.automatic.through !== expected.through ||
		bookmarkTriggers.some(
			(rule) => state.automatic?.startedAfter[rule] !== expected.startedAfter[rule],
		)
	)
		return null;
	const byId = new Map(state.bookmarks.map((entry) => [entry.id, entry]));
	for (const { id, at } of entries) {
		if (!byId.has(id)) byId.set(id, { id, at, automatic: true });
	}
	const saved = [...byId.values()];
	const manual = saved.filter((entry) => !entry.automatic);
	const automatic = saved.filter((entry) => entry.automatic).sort((a, b) => b.id - a.id);
	const bookmarks = [...manual, ...automatic.slice(0, AUTOMATIC_BOOKMARK_LIMIT)];
	write(storage, team, { bookmarks, automatic: { ...expected, through } });
	return bookmarks;
}
