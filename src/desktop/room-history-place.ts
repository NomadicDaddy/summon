import type { LocalEvent } from '../local-room.ts';

import { readableError } from './ipc-error.ts';

/**
 * A jump to one Room message. `onScreen` shows a message already drawn where it is instead of
 * loading its history page. `beforeFocus` reveals the target if another pane covers it.
 * `settle` hears null once the target is drawn and focused, or the error.
 */
export interface JumpRequest {
	id: number;
	onScreen?: boolean;
	beforeFocus?: () => void;
	settle?: (error: Error | null) => void;
}

/** The `room-place-jump` event's detail: a bare id, or a JumpRequest. */
function jumpRequest(detail: unknown): JumpRequest | null {
	const value =
		typeof detail === 'number'
			? { id: detail }
			: detail && typeof detail === 'object'
				? (detail as Partial<JumpRequest>)
				: null;
	const id = value?.id;
	const settle = typeof value?.settle === 'function' ? value.settle : undefined;
	if (
		typeof id !== 'number' ||
		!Number.isSafeInteger(id) ||
		id < 1 ||
		id === Number.MAX_SAFE_INTEGER
	) {
		settle?.(new Error('Invalid Room message id.'));
		return null;
	}
	return {
		id,
		...(value?.onScreen === true ? { onScreen: true } : {}),
		...(typeof value?.beforeFocus === 'function' ? { beforeFocus: value.beforeFocus } : {}),
		...(settle ? { settle } : {}),
	};
}

/** A bounded transcript view around an older read or leave marker. */
export function setupRoomHistory(
	messages: HTMLElement,
	get: (id: string) => HTMLElement,
	append: (event: LocalEvent, before?: Element | null) => void,
	redraw: () => void,
	head: () => number,
	busy: () => boolean,
	showLatest: () => void,
	report: (message: string) => void,
): { isBrowsing: () => boolean; updateHead: () => void } {
	const older = get('room-load-older') as HTMLButtonElement;
	const newer = get('room-load-newer') as HTMLButtonElement;
	const latest = get('room-show-latest') as HTMLButtonElement;
	let browsing = false;
	let loading = false;
	let oldest = 0;
	let last = 0;
	let moreOlder = false;
	let moreNewer = false;
	const renderedIds = (): number[] =>
		[...messages.querySelectorAll<HTMLElement>('article.room-message[data-room-id]')]
			.map((item) => Number(item.dataset.roomId))
			.filter((id) => Number.isSafeInteger(id) && id > 0);
	const buttons = (): void => {
		older.hidden = newer.hidden = latest.hidden = !browsing;
		older.disabled = loading || !moreOlder;
		newer.disabled = loading || (!moreNewer && last >= head());
		latest.disabled = loading || busy();
	};
	// Every accepted jump goes through `request`: it replaces and settles any jump still waiting,
	// then runs at once or waits for the Room poll or the history load in flight. Every load drains
	// the queue when it settles, so the operator's latest choice is the one that runs and an older
	// one never lands after it (Roger F1 on 72295fa; Roger #65194 and Morticia F3 on c5979d9).
	// `settle` hears null once the message is drawn and focused, or the error.
	let queued: JumpRequest | null = null;
	const runQueued = (): void => {
		if (!queued || loading || busy()) return;
		const next = queued;
		queued = null;
		jump(next);
	};
	const request = (next: JumpRequest): void => {
		queued?.settle?.(new Error('A later jump replaced this one.'));
		queued = next;
		runQueued();
	};
	const show = (target: HTMLElement, beforeFocus?: () => void): void => {
		beforeFocus?.();
		target.scrollIntoView({ block: 'center' });
		target.tabIndex = -1;
		target.focus({ preventScroll: true });
	};
	const jump = ({ id, onScreen, beforeFocus, settle }: JumpRequest): void => {
		const drawn = document.getElementById(`room-message-${id}`);
		if (onScreen && drawn && messages.contains(drawn)) {
			show(drawn, beforeFocus);
			settle?.(null);
			return;
		}
		loading = true;
		buttons();
		void window.team
			.roomBefore(id + 1)
			.then((page) => {
				if (!page.events.some((item) => item.id === id))
					throw new Error(`Message #${id} is not in readable Room history.`);
				browsing = true;
				messages.replaceChildren();
				for (const item of page.events) append(item);
				oldest = page.nextBefore;
				last = page.events.at(-1)?.id ?? id;
				moreOlder = page.more;
				moreNewer = last < head();
				redraw();
				const target = document.getElementById(`room-message-${id}`);
				if (!target || !messages.contains(target))
					throw new Error(`Message #${id} was not drawn.`);
				show(target, beforeFocus);
				settle?.(null);
			})
			.catch((cause: unknown) => {
				report(`Room place unavailable: ${readableError(cause)}`);
				settle?.(new Error(readableError(cause)));
			})
			.finally(() => {
				loading = false;
				buttons();
				runQueued();
			});
	};
	messages.addEventListener('room-place-jump', (event) => {
		const accepted = jumpRequest((event as CustomEvent<unknown>).detail);
		if (accepted) request(accepted);
	});
	older.addEventListener('click', () => {
		if (!browsing || !moreOlder || loading) return;
		loading = true;
		buttons();
		void window.team
			.roomBefore(oldest)
			.then((page) => {
				if (page.events.length === 0 || page.nextBefore >= oldest)
					throw new Error('Older Room history made no progress.');
				const first = messages.firstElementChild;
				const viewportTop = messages.getBoundingClientRect().top + messages.clientTop;
				const anchor = [...messages.querySelectorAll('article.room-message')].find(
					(message) => message.getBoundingClientRect().bottom > viewportTop,
				);
				const beforeTop = anchor?.getBoundingClientRect().top;
				for (const item of page.events) append(item, first);
				oldest = page.nextBefore;
				moreOlder = page.more;
				const renderedLast = renderedIds().at(-1);
				if (renderedLast !== undefined && renderedLast < last) {
					last = renderedLast;
					moreNewer = true;
				}
				redraw();
				// Chromium may have already compensated, except at the very top of the list.
				if (anchor && beforeTop !== undefined && messages.contains(anchor)) {
					const shift = anchor.getBoundingClientRect().top - beforeTop;
					if (Math.abs(shift) > 1) messages.scrollTop += shift;
				}
			})
			.catch((cause: unknown) => {
				report(`Older Room page unavailable: ${readableError(cause)}`);
			})
			.finally(() => {
				loading = false;
				buttons();
				runQueued();
			});
	});
	const caughtUp = (): boolean => !moreNewer && last >= head();
	const atBottom = (): boolean =>
		messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 2;
	// Back to the live Room without clearing the page: everything up to the head is already drawn,
	// so new posts append and follow as usual. Never while a refresh is in flight, because that
	// refresh has advanced the head over posts it skipped drawing while browsing.
	const rejoin = (): void => {
		if (!browsing || loading || busy() || !caughtUp()) return;
		browsing = false;
		buttons();
		redraw();
	};
	const loadNewer = (): void => {
		if (!browsing || loading || caughtUp()) return;
		loading = true;
		buttons();
		void window.team
			.roomRead(last)
			.then((page) => {
				if (page.events.length === 0 || page.nextCursor <= last)
					throw new Error('Newer Room history made no progress.');
				for (const item of page.events) append(item);
				last = page.nextCursor;
				moreNewer = page.more;
				const renderedFirst = renderedIds()[0];
				if (renderedFirst !== undefined && renderedFirst > oldest) {
					oldest = renderedFirst;
					moreOlder = true;
				}
				redraw();
			})
			.catch((cause: unknown) => {
				report(`Newer Room page unavailable: ${readableError(cause)}`);
			})
			.finally(() => {
				loading = false;
				buttons();
				runQueued();
			});
	};
	newer.addEventListener('click', loadNewer);
	// A reader who scrolls to the bottom of a history page is asking for what comes next. Before
	// this, the page simply ended there and only the Newer button moved on (Phillip #44950).
	messages.addEventListener('scroll', () => {
		if (!browsing || loading || busy() || !atBottom()) return;
		if (caughtUp()) rejoin();
		else loadNewer();
	});
	const leaveHistory = (): void => {
		if (loading || busy()) return;
		browsing = false;
		messages.replaceChildren();
		buttons();
		showLatest();
	};
	latest.addEventListener('click', leaveHistory);
	// Called after each refresh has settled. A reader at the bottom gets what the scroll handler
	// would have given them: the scroll may have come while the refresh was in flight and been
	// dropped, or the page may be too short to scroll at all, and no further scroll event will
	// come (Roger #45001, Morticia #44997).
	const updateHead = (): void => {
		buttons();
		runQueued();
		if (!browsing || !atBottom()) return;
		if (caughtUp()) rejoin();
		else loadNewer();
	};
	return { isBrowsing: () => browsing, updateHead };
}
