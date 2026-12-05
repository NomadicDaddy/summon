// Room bookmarks in the Team Window (record room-message-bookmarks, Phillip #63854 and #63998).
// Every message gets a Bookmark button that becomes Remove bookmark once set, and B toggles the
// message whose button has focus. A bookmarked message carries a "Bookmarked" label with a star,
// so the state never rests on colour. Bookmarks carry no note. They change nothing in the Room
// itself: no post, cursor, receipt, read marker or left-off place.

import type { LocalEvent } from '../local-room.ts';
import type { RoomBookmark } from './room-bookmarks-store.ts';
import type { TeamSnapshot } from './types.ts';

import { readableError } from './ipc-error.ts';
import { setupAutomaticBookmarks } from './room-auto-bookmarks.ts';
import { setupBookmarksPane } from './room-bookmarks-pane.ts';
import {
	addBookmark,
	BookmarkRefused,
	parseBookmarks,
	removeBookmark,
	roomBookmarksKey,
} from './room-bookmarks-store.ts';

export interface RoomBookmarks {
	selectTeam: (team: string | undefined) => void;
	setNames: (agents: TeamSnapshot['agents'], operator: TeamSnapshot['operator']) => void;
	control: (item: HTMLElement, event: LocalEvent) => void;
	poll: (head: number, arrived: LocalEvent[]) => Promise<void>;
}

export function setupRoomBookmarks(
	messages: HTMLElement,
	report: (message: string) => void,
): RoomBookmarks {
	let team: string | undefined;
	let selected = false;
	// null: the saved value is invalid, so nothing may change until it is repaired.
	let list: null | RoomBookmark[] = [];
	const bookmark = (id: number): RoomBookmark | undefined =>
		list?.find((entry) => entry.id === id);
	const decorate = (item: HTMLElement): void => {
		const id = Number(item.dataset.roomId);
		const saved = bookmark(id);
		const on = Boolean(saved);
		const promote = saved?.automatic === true;
		const button = item.querySelector<HTMLButtonElement>(':scope > .room-bookmark');
		if (button) {
			button.textContent = promote ? 'Keep bookmark' : on ? 'Remove bookmark' : 'Bookmark';
			button.setAttribute('aria-pressed', String(on));
			button.setAttribute(
				'aria-label',
				promote
					? `Keep the automatic bookmark for message #${id}`
					: on
						? `Remove the bookmark from message #${id}`
						: `Bookmark message #${id}`,
			);
			button.disabled = list === null;
		}
		const mark = item.querySelector(':scope > .room-bookmark-mark');
		if (!on) {
			mark?.remove();
			return;
		}
		const label = mark ?? document.createElement('span');
		label.className = 'room-bookmark-mark';
		label.textContent = promote ? '★ Auto bookmark' : '★ Bookmarked';
		if (!mark) (item.querySelector(':scope > small') ?? item.firstElementChild)?.after(label);
	};
	const redraw = (): void => {
		for (const item of messages.querySelectorAll<HTMLElement>(
			'article.room-message[data-room-id]',
		))
			decorate(item);
		pane.render();
	};
	const load = (): void => {
		try {
			list = parseBookmarks(localStorage.getItem(roomBookmarksKey(team)));
		} catch (cause: unknown) {
			list = null;
			report(
				`Saved Room bookmarks cannot be read, so they were left as they are: ${readableError(cause)}`,
			);
		}
	};
	const change = (id: number, run: () => RoomBookmark[]): void => {
		if (!selected) return;
		if (list === null) {
			report(
				'Saved Room bookmarks are invalid, so bookmarks cannot change. Nothing was saved.',
			);
			return;
		}
		try {
			list = run();
		} catch (cause: unknown) {
			if (cause instanceof BookmarkRefused) report(`Bookmark not saved: ${cause.message}`);
			else {
				report(`Bookmarks unchanged: ${readableError(cause)}`);
				load();
			}
		}
		const item = document.getElementById(`room-message-${id}`);
		if (item && messages.contains(item)) decorate(item);
		pane.render();
	};
	const promote = (id: number): void =>
		change(id, () => addBookmark(localStorage, team, id, new Date().toISOString()));
	const toggle = (id: number): void => {
		const saved = bookmark(id);
		if (saved && !saved.automatic) change(id, () => removeBookmark(localStorage, team, id));
		else promote(id);
	};
	const pane = setupBookmarksPane(
		messages,
		() => list,
		(id) => change(id, () => removeBookmark(localStorage, team, id)),
		promote,
	);
	const automatic = setupAutomaticBookmarks((saved) => {
		list = saved;
		redraw();
	}, report);
	messages.addEventListener('keydown', (event) => {
		if (event.key.toLowerCase() !== 'b' || event.ctrlKey || event.metaKey || event.altKey)
			return;
		const target = event.target;
		if (!(target instanceof HTMLElement)) return;
		if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
		const item = target.closest<HTMLElement>('article.room-message[data-room-id]');
		if (!item || !messages.contains(item)) return;
		event.preventDefault();
		if (!event.repeat) toggle(Number(item.dataset.roomId));
	});
	return {
		selectTeam: (name) => {
			if (selected && team === name) return;
			team = name;
			selected = true;
			load();
			automatic.selectTeam(team);
			pane.reset();
			redraw();
		},
		setNames: automatic.setNames,
		poll: automatic.poll,
		control: (item, event) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'room-bookmark';
			button.title = 'Bookmark this message (B)';
			button.addEventListener('click', () => toggle(event.id));
			item.append(button);
			decorate(item);
		},
	};
}
