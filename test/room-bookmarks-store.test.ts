import { describe, expect, test } from 'bun:test';

import {
	addBookmark,
	AUTOMATIC_BOOKMARK_LIMIT,
	automaticBookmarks,
	BOOKMARK_LIMIT,
	BookmarkRefused,
	newestFirst,
	parseBookmarks,
	removeBookmark,
	roomBookmarksKey,
	saveAutomaticBookmarks,
	setBookmarkRule,
} from '../src/desktop/room-bookmarks-store.ts';
import { parseRoomPlace, roomPlaceKey, saveRoomPlace } from '../src/desktop/room-read-place.ts';

/** localStorage's two calls the store uses, over a Map; `full` makes the next write throw. */
function memory(): Pick<Storage, 'getItem' | 'setItem'> & {
	map: Map<string, string>;
	full: boolean;
} {
	const map = new Map<string, string>();
	return {
		map,
		full: false,
		getItem(key) {
			return map.get(key) ?? null;
		},
		setItem(key, value) {
			if (this.full) throw new DOMException('Quota exceeded', 'QuotaExceededError');
			map.set(key, value);
		},
	};
}

const at = (minute: number): string => new Date(Date.UTC(2026, 10, 23, 1, minute)).toISOString();

describe('Room bookmarks store', () => {
	test('adds, keeps one entry per message, and removes', () => {
		const storage = memory();
		expect(addBookmark(storage, 'alpha', 12, at(1))).toEqual([{ id: 12, at: at(1) }]);
		expect(addBookmark(storage, 'alpha', 12, at(2))).toEqual([{ id: 12, at: at(1) }]);
		addBookmark(storage, 'alpha', 40, at(3));
		expect(removeBookmark(storage, 'alpha', 12)).toEqual([{ id: 40, at: at(3) }]);
		expect(parseBookmarks(storage.getItem(roomBookmarksKey('alpha')))).toEqual([
			{ id: 40, at: at(3) },
		]);
	});

	test('lists newest first, and the later message first when times tie', () => {
		expect(
			newestFirst([
				{ id: 5, at: at(1) },
				{ id: 9, at: at(4) },
				{ id: 7, at: at(4) },
			]).map((entry) => entry.id),
		).toEqual([9, 7, 5]);
	});

	test('keeps each team apart, named as the Room place names it', () => {
		const storage = memory();
		addBookmark(storage, 'alpha', 3, at(1));
		addBookmark(storage, undefined, 4, at(1));
		addBookmark(storage, 'a b/c', 5, at(1));
		expect(roomBookmarksKey('a b/c')).toBe(
			roomPlaceKey('a b/c').replace('room-read-place:', 'room-bookmarks:'),
		);
		expect([...storage.map.keys()].sort()).toEqual([
			'room-bookmarks:default',
			'room-bookmarks:named:a%20b%2Fc',
			'room-bookmarks:named:alpha',
		]);
		expect(removeBookmark(storage, 'alpha', 4)).toEqual([{ id: 3, at: at(1) }]);
	});

	test('an invalid saved value is an error and is never replaced', () => {
		for (const raw of [
			'not json',
			'{}',
			'[{"id":0,"at":"2026-11-23T01:00:00.000Z"}]',
			'[{"id":2,"at":"later"}]',
			'[{"id":2,"at":"2026-11-23T01:00:00.000Z"},{"id":2,"at":"2026-11-23T01:00:00.000Z"}]',
		]) {
			const storage = memory();
			storage.map.set(roomBookmarksKey('alpha'), raw);
			expect(() => parseBookmarks(raw)).toThrow();
			expect(() => addBookmark(storage, 'alpha', 7, at(1))).toThrow();
			expect(() => removeBookmark(storage, 'alpha', 7)).toThrow();
			expect(storage.map.get(roomBookmarksKey('alpha'))).toBe(raw);
		}
	});

	test(`refuses the bookmark after ${BOOKMARK_LIMIT}, keeping every saved one`, () => {
		const storage = memory();
		for (let id = 1; id <= BOOKMARK_LIMIT; id++) addBookmark(storage, 'alpha', id, at(1));
		const before = storage.map.get(roomBookmarksKey('alpha'));
		expect(() => addBookmark(storage, 'alpha', BOOKMARK_LIMIT + 1, at(2))).toThrow(
			BookmarkRefused,
		);
		expect(() => addBookmark(storage, 'alpha', BOOKMARK_LIMIT + 1, at(2))).toThrow(
			/already has 200 bookmarks/u,
		);
		expect(storage.map.get(roomBookmarksKey('alpha'))).toBe(before);
		expect(addBookmark(storage, 'alpha', 1, at(3))).toHaveLength(BOOKMARK_LIMIT);
		expect(() =>
			parseBookmarks(
				JSON.stringify([...Array(201).keys()].map((n) => ({ id: n + 1, at: at(1) }))),
			),
		).toThrow();
	});

	test('a full store refuses with its reason and drops nothing', () => {
		const storage = memory();
		addBookmark(storage, 'alpha', 1, at(1));
		const before = storage.map.get(roomBookmarksKey('alpha'));
		storage.full = true;
		expect(() => addBookmark(storage, 'alpha', 2, at(2))).toThrow(BookmarkRefused);
		expect(() => addBookmark(storage, 'alpha', 2, at(2))).toThrow(/storage is full/u);
		expect(() => removeBookmark(storage, 'alpha', 1)).toThrow(BookmarkRefused);
		expect(storage.map.get(roomBookmarksKey('alpha'))).toBe(before);
	});

	test('a Room place saved before bookmarks existed still loads with both markers', () => {
		expect(parseRoomPlace('{"readThrough":120,"leftAt":118}')).toEqual({
			readThrough: 120,
			leftAt: 118,
		});
	});

	test('bookmarks survive Room place saves, and place saves keep their own value', () => {
		const storage = memory();
		addBookmark(storage, 'alpha', 9, at(1));
		saveRoomPlace(storage, 'alpha', { readThrough: 30, leftAt: 25 });
		saveRoomPlace(storage, 'alpha', { readThrough: 31, leftAt: 31 });
		expect(parseBookmarks(storage.getItem(roomBookmarksKey('alpha')))).toEqual([
			{ id: 9, at: at(1) },
		]);
		expect(parseRoomPlace(storage.getItem(roomPlaceKey('alpha')))).toEqual({
			readThrough: 31,
			leftAt: 31,
		});
		addBookmark(storage, 'alpha', 10, at(2));
		expect(parseRoomPlace(storage.getItem(roomPlaceKey('alpha')))).toEqual({
			readThrough: 31,
			leftAt: 31,
		});
	});

	test('starts independent rules at the current Room head and saves them for only one team', () => {
		const storage = memory();
		setBookmarkRule(storage, 'alpha', 'mentions', 12);
		setBookmarkRule(storage, 'alpha', 'replies', 15);
		setBookmarkRule(storage, 'alpha', 'sent', 18);
		setBookmarkRule(storage, 'alpha', 'replies', null);
		expect(automaticBookmarks(storage, 'alpha')).toEqual({
			through: 12,
			startedAfter: { mentions: 12, replies: null, sent: 18 },
		});
		expect(automaticBookmarks(storage, 'beta')).toEqual({
			through: 0,
			startedAfter: { mentions: null, replies: null, sent: null },
		});
	});

	test('keeps separate limits, preserves manual entries and promotes without duplicating', () => {
		const storage = memory();
		for (let id = 1; id <= BOOKMARK_LIMIT; id++) addBookmark(storage, 'alpha', id, at(1));
		setBookmarkRule(storage, 'alpha', 'mentions', BOOKMARK_LIMIT);
		const start = automaticBookmarks(storage, 'alpha');
		const matches = Array.from({ length: AUTOMATIC_BOOKMARK_LIMIT + 1 }, (_, index) => ({
			id: BOOKMARK_LIMIT + 1 + index,
			at: at(2),
		}));
		const through = BOOKMARK_LIMIT + AUTOMATIC_BOOKMARK_LIMIT + 1;
		const updated = saveAutomaticBookmarks(storage, 'alpha', start, through, [
			{ id: 1, at: at(2) },
			...matches,
		]);
		expect(updated?.filter(({ automatic }) => automatic)).toHaveLength(
			AUTOMATIC_BOOKMARK_LIMIT,
		);
		expect(updated?.filter(({ automatic }) => !automatic)).toHaveLength(BOOKMARK_LIMIT);
		expect(updated?.find(({ id }) => id === 1)).toEqual({ id: 1, at: at(1) });
		expect(updated?.find(({ id }) => id === BOOKMARK_LIMIT + 1)).toBeUndefined();
		expect(() => addBookmark(storage, 'alpha', through, at(3))).toThrow(BookmarkRefused);
		removeBookmark(storage, 'alpha', 1);
		const promoted = addBookmark(storage, 'alpha', through, at(3));
		expect(promoted.filter(({ id }) => id === through)).toEqual([{ id: through, at: at(3) }]);
		expect(promoted).toHaveLength(BOOKMARK_LIMIT + AUTOMATIC_BOOKMARK_LIMIT - 1);
		removeBookmark(storage, 'alpha', through - 1);
		expect(saveAutomaticBookmarks(storage, 'alpha', start, through, matches)).toBeNull();
		expect(parseBookmarks(storage.getItem(roomBookmarksKey('alpha')))).toHaveLength(
			BOOKMARK_LIMIT + AUTOMATIC_BOOKMARK_LIMIT - 2,
		);
	});

	test('saves matches and cursor together and ignores results from an old rule configuration', () => {
		const storage = memory();
		setBookmarkRule(storage, 'alpha', 'sent', 12);
		const old = automaticBookmarks(storage, 'alpha');
		setBookmarkRule(storage, 'alpha', 'sent', null);
		expect(
			saveAutomaticBookmarks(storage, 'alpha', old, 13, [{ id: 13, at: at(1) }]),
		).toBeNull();
		setBookmarkRule(storage, 'alpha', 'sent', 15);
		const current = automaticBookmarks(storage, 'alpha');
		const key = roomBookmarksKey('alpha');
		const before = storage.map.get(key);
		storage.full = true;
		expect(() =>
			saveAutomaticBookmarks(storage, 'alpha', current, 16, [{ id: 16, at: at(1) }]),
		).toThrow(BookmarkRefused);
		expect(storage.map.get(key)).toBe(before);
		expect(automaticBookmarks(storage, 'alpha').through).toBe(15);
	});
});
