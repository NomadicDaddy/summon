// The Bookmarks pane, opened from the Room header (record room-message-bookmarks clauses 3 and 4;
// Phillip #63998 chose a pane, not a filter over the Room). Each bookmark shows its message's
// sender, time and first line, all as text nodes, with Jump and Remove. Jump scrolls to a message
// already on screen; otherwise it hands the id to the Room place's jump-to-post path, which loads
// the bounded history page around it. Neither moves the read marker or the left-off place.

import type { LocalEvent } from '../local-room.ts';
import type { RoomBookmark } from './room-bookmarks-store.ts';

import { readableError } from './ipc-error.ts';
import { AUTOMATIC_BOOKMARK_LIMIT, BOOKMARK_LIMIT, newestFirst } from './room-bookmarks-store.ts';

type Lookup =
	| { kind: 'beyond' }
	| { kind: 'error'; message: string }
	| { kind: 'found'; event: LocalEvent }
	| { kind: 'gone' };

const TARGET = 'room-bookmark-target';

/** Where a bookmarked message stands in readable Room history. */
async function lookup(id: number): Promise<Lookup> {
	try {
		const page = await window.team.roomBefore(id + 1);
		const event = page.events.find((item) => item.id === id);
		if (event) return { kind: 'found', event };
		if (page.events.length > 0) return { kind: 'gone' };
		// Nothing at or before it: older than everything readable, unless the Room is empty.
		const latest = await window.team.roomBefore(Number.MAX_SAFE_INTEGER);
		return latest.events.length > 0 ? { kind: 'beyond' } : { kind: 'gone' };
	} catch (cause: unknown) {
		return { kind: 'error', message: readableError(cause) };
	}
}

const unavailable = (id: number, found: Exclude<Lookup, { kind: 'found' }>): string =>
	found.kind === 'gone'
		? `Message #${id} no longer exists in the Room. You can remove this bookmark.`
		: found.kind === 'beyond'
			? `Message #${id} is older than the Room history this window can read. The bookmark is kept.`
			: `Message #${id} could not be looked up: ${found.message}`;

function firstLine(event: LocalEvent): string {
	const line =
		event.text
			.split(/\r?\n/u)
			.find((part) => part.trim() !== '')
			?.trim() ?? '';
	if (line === '') return event.image ? '(image)' : '(no text)';
	return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

export function setupBookmarksPane(
	messages: HTMLElement,
	bookmarks: () => null | readonly RoomBookmark[],
	remove: (id: number) => void,
	promote: (id: number) => void,
): { render: () => void; reset: () => void } {
	const get = (id: string): HTMLElement => {
		const node = document.getElementById(id);
		if (!node) throw new Error(`Missing Room bookmarks element ${id}`);
		return node;
	};
	const toggle = get('room-bookmarks-toggle') as HTMLButtonElement;
	const pane = get('room-bookmarks');
	const close = get('room-bookmarks-close');
	const head = get('room-bookmarks-head');
	const status = get('room-bookmarks-status');
	const list = get('room-bookmarks-list');
	const shortWindow = matchMedia('(max-height: 560px)');
	const syncConversation = (): void => {
		const covered = !pane.hidden && shortWindow.matches;
		if (covered && messages.contains(document.activeElement))
			close.focus({ preventScroll: true });
		messages.inert = covered;
	};
	shortWindow.addEventListener('change', syncConversation);
	const updateOverflow = (): void => {
		pane.toggleAttribute(
			'data-more-below',
			pane.scrollHeight - pane.clientHeight - pane.scrollTop > 1,
		);
	};
	pane.addEventListener('scroll', updateOverflow);
	const layout = new ResizeObserver(() => {
		pane.style.setProperty(
			'--bookmark-head-height',
			`${head.getBoundingClientRect().height}px`,
		);
		updateOverflow();
	});
	layout.observe(pane);
	layout.observe(head);
	layout.observe(list);
	layout.observe(get('room-bookmark-auto'));
	const visibleBounds = (): { top: number; bottom: number } => {
		const viewport = pane.getBoundingClientRect();
		const padding = getComputedStyle(pane);
		return {
			top: viewport.top + parseFloat(padding.scrollPaddingTop),
			bottom: viewport.bottom - parseFloat(padding.scrollPaddingBottom),
		};
	};
	pane.addEventListener('focusin', (event) => {
		if (
			!(event.target instanceof HTMLElement) ||
			event.target === pane ||
			head.contains(event.target)
		)
			return;
		const { top, bottom } = visibleBounds();
		const control = event.target.getBoundingClientRect();
		if (control.top < top) pane.scrollTop += control.top - top;
		else if (control.bottom > bottom) pane.scrollTop += control.bottom - bottom;
		updateOverflow();
	});
	const found = new Map<number, Promise<Lookup>>();
	const highlight = (item: HTMLElement): void => {
		for (const old of messages.querySelectorAll(`.${TARGET}`)) old.classList.remove(TARGET);
		item.classList.add(TARGET);
	};
	// Each entry's outcome is kept here, not on its node: any bookmark change re-renders the list,
	// and the newest node shows what the jump came to (Morticia's nit on c5979d9).
	const outcomes = new Map<number, string>();
	const setNote = (id: number, text: string): void => {
		if (text === '') outcomes.delete(id);
		else outcomes.set(id, text);
		const node = list.querySelector(`li[data-room-id="${id}"] .room-bookmark-note`);
		if (node) node.textContent = text;
	};
	// Every Jump, on screen or not, is one request on the Room place's path, so the latest choice
	// replaces any jump still waiting there (Morticia F3 on c5979d9). The path shows a message
	// already drawn where it is, and otherwise loads its history page once nothing is in flight.
	let latest = 0;
	const jump = async (id: number): Promise<void> => {
		const mine = ++latest;
		setNote(id, '');
		const drawn = document.getElementById(`room-message-${id}`);
		if (!drawn || !messages.contains(drawn)) {
			const where = await lookup(id);
			if (mine !== latest) return;
			found.set(id, Promise.resolve(where));
			if (where.kind !== 'found') {
				setNote(id, unavailable(id, where));
				return;
			}
		}
		setNote(id, `Going to message #${id}…`);
		const beforeFocus = (): void => {
			if (mine === latest && !pane.hidden && shortWindow.matches) show(false, false);
		};
		const settle = (error: Error | null): void => {
			if (mine !== latest) return;
			const target = document.getElementById(`room-message-${id}`);
			if (error || !target || !messages.contains(target)) {
				setNote(
					id,
					`Could not go to message #${id}: ${error?.message ?? 'it was not drawn.'}`,
				);
				if (document.activeElement === document.body && !toggle.closest('[hidden]')) {
					const action = pane.hidden
						? toggle
						: (list.querySelector<HTMLButtonElement>(
								`li[data-room-id="${id}"] button`,
							) ?? close);
					action.focus({ preventScroll: true });
				}
				return;
			}
			setNote(id, '');
			highlight(target);
		};
		messages.dispatchEvent(
			new CustomEvent('room-place-jump', {
				detail: { id, onScreen: true, beforeFocus, settle },
			}),
		);
	};
	const entry = (bookmark: RoomBookmark): HTMLLIElement => {
		const item = document.createElement('li');
		item.className = 'room-bookmark-entry';
		item.dataset.roomId = String(bookmark.id);
		const sender = document.createElement('strong');
		const when = document.createElement('small');
		const line = document.createElement('p');
		const note = document.createElement('p');
		note.className = 'room-bookmark-note';
		note.textContent = outcomes.get(bookmark.id) ?? '';
		sender.textContent = `#${bookmark.id}`;
		line.textContent = 'Looking up the message…';
		const go = document.createElement('button');
		go.type = 'button';
		go.textContent = 'Jump';
		go.setAttribute('aria-label', `Jump to bookmarked message #${bookmark.id}`);
		go.addEventListener('click', () => void jump(bookmark.id));
		const drop = document.createElement('button');
		drop.type = 'button';
		drop.textContent = 'Remove';
		drop.setAttribute('aria-label', `Remove the bookmark from message #${bookmark.id}`);
		drop.addEventListener('click', () => remove(bookmark.id));
		item.append(sender, when);
		if (bookmark.automatic) {
			const label = document.createElement('span');
			label.className = 'room-bookmark-auto-label';
			label.textContent = 'Auto';
			item.append(label);
		}
		item.append(line, note, go);
		if (bookmark.automatic) {
			const keep = document.createElement('button');
			keep.type = 'button';
			keep.textContent = 'Keep bookmark';
			keep.setAttribute(
				'aria-label',
				`Keep the automatic bookmark for message #${bookmark.id}`,
			);
			keep.addEventListener('click', () => promote(bookmark.id));
			item.append(keep);
		}
		item.append(drop);
		let pending = found.get(bookmark.id);
		if (!pending) {
			pending = lookup(bookmark.id);
			found.set(bookmark.id, pending);
		}
		void pending.then((where) => {
			if (where.kind !== 'found') {
				line.textContent = '';
				if (!outcomes.has(bookmark.id)) note.textContent = unavailable(bookmark.id, where);
				return;
			}
			const { event } = where;
			sender.textContent = event.sender.kind === 'user' ? 'You' : event.sender.id;
			when.textContent = `${new Date(event.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · #${event.id}`;
			line.textContent = firstLine(event);
		});
		return item;
	};
	const render = (): void => {
		const saved = bookmarks();
		const count = saved?.length ?? 0;
		toggle.textContent = count > 0 ? `Bookmarks (${count})` : 'Bookmarks';
		if (pane.hidden) return;
		const scrollTop = pane.scrollTop;
		const active = document.activeElement;
		const focus = active instanceof HTMLButtonElement && list.contains(active) ? active : null;
		const row = focus?.closest<HTMLElement>('li');
		const oldTop = focus?.getBoundingClientRect().top ?? 0;
		list.replaceChildren();
		if (saved === null) {
			status.textContent =
				'Saved bookmarks are invalid, so none are listed. They were left as they are.';
			if (focus) pane.focus({ preventScroll: true });
			return;
		}
		const liveIds = new Set(saved.map((item) => item.id));
		for (const id of found.keys()) if (!liveIds.has(id)) found.delete(id);
		for (const id of outcomes.keys()) if (!liveIds.has(id)) outcomes.delete(id);
		const automatic = saved.filter((item) => item.automatic).length;
		if (saved.length === 0) {
			status.textContent =
				'No bookmarks yet. Use Bookmark on a message, or press B while one of its buttons has focus.';
		} else if (automatic > 0) {
			status.textContent = `${saved.length - automatic} of ${BOOKMARK_LIMIT} manual, ${automatic} of ${AUTOMATIC_BOOKMARK_LIMIT} automatic, newest first.`;
		} else {
			status.textContent = `${saved.length} of ${BOOKMARK_LIMIT} bookmarks, newest first.`;
		}
		for (const bookmark of newestFirst(saved)) list.append(entry(bookmark));
		pane.scrollTop = scrollTop;
		if (!row || !focus) return;
		// Cached message text is filled in promise callbacks. Measure once those rows have settled.
		queueMicrotask(() => {
			if (pane.hidden || document.activeElement !== document.body) return;
			pane.scrollTop = scrollTop;
			const sameRow = list.querySelector(`li[data-room-id="${row.dataset.roomId}"]`);
			const label = focus.getAttribute('aria-label');
			const buttons = [...list.querySelectorAll('button')];
			const sameAction = buttons.find(
				(button) => button.getAttribute('aria-label') === label,
			);
			const remainingAction = sameRow?.querySelector('button');
			if (remainingAction && !sameAction) {
				// Keeping a bookmark moves its row to the newest-first position.
				remainingAction.scrollIntoView({ block: 'nearest' });
				remainingAction.focus({ preventScroll: true });
				return;
			}
			const { top, bottom } = visibleBounds();
			const isVisible = (button: HTMLButtonElement): boolean => {
				const bounds = button.getBoundingClientRect();
				return bounds.top >= top && bounds.bottom <= bottom;
			};
			const nearby = buttons
				.filter(isVisible)
				.sort(
					(a, b) =>
						Math.abs(a.getBoundingClientRect().top - oldTop) -
						Math.abs(b.getBoundingClientRect().top - oldTop),
				);
			const target = sameAction && isVisible(sameAction) ? sameAction : (nearby[0] ?? pane);
			target.focus({ preventScroll: true });
		});
	};
	function show(open: boolean, restoreFocus = true): void {
		const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 2;
		const top = messages.getBoundingClientRect().top;
		const anchor = following
			? undefined
			: [...messages.querySelectorAll<HTMLElement>('article[data-room-id]')].find(
					(post) => post.getBoundingClientRect().bottom > top,
				);
		const offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
		pane.hidden = !open;
		toggle.setAttribute('aria-expanded', String(open));
		syncConversation();
		if (following) messages.scrollTop = messages.scrollHeight;
		else if (anchor) {
			messages.scrollTop +=
				anchor.getBoundingClientRect().top - messages.getBoundingClientRect().top - offset;
		}
		if (!open) {
			if (restoreFocus) toggle.focus({ preventScroll: true });
			return;
		}
		found.clear();
		render();
		pane.scrollTop = 0;
		(pane.querySelector<HTMLInputElement>('#room-bookmark-auto input:enabled') ?? pane).focus({
			preventScroll: true,
		});
	}
	pane.tabIndex = -1;
	toggle.addEventListener('click', () => show(pane.hidden !== false));
	close.addEventListener('click', () => show(false));
	pane.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape') return;
		event.stopPropagation();
		show(false);
	});
	return {
		render,
		reset: () => {
			latest++;
			found.clear();
			outcomes.clear();
		},
	};
}
