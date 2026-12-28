import type { LocalEvent } from '../local-room.ts';
import type { TeamSnapshot } from './types.ts';

import { setupCommunicationHalt } from './communication-halt.ts';
import { setupComposerHistory } from './composer-history.ts';
import { faultText, reportFault } from './fault-report.ts';
import { readableError } from './ipc-error.ts';
import { setupMacroBar } from './macro-bar.ts';
import { roomAttachments } from './room-attachments.ts';
import { setupRoomAutoRead } from './room-auto-read.ts';
import { setupRoomBookmarks } from './room-bookmarks.ts';
import { setupCollapseToggle } from './room-collapse.ts';
import { setupRoomHistory } from './room-history-place.ts';
import { renderRoomLinks, roomLinkOpeners } from './room-links.ts';
import { roomMessageAppender } from './room-message.ts';
import { roomFoldRecipients, roomNames } from './room-names.ts';
import { markDecided } from './room-questions.ts';
import { setupRoomReadPlace } from './room-read-place.ts';
import { linkReferences, setupRoomReferences } from './room-references.ts';
import { setupRoomReplyLists } from './room-reply-lists.ts';

export function setupRoom(): (snapshot: TeamSnapshot) => void {
	let names = roomNames([]);
	let recipients = roomFoldRecipients([]);
	let rosterKey = '';
	// The roster as last seen, read at copy time so a Shift+click reports the teammate's model as
	// the window currently knows it (model metadata changes without the roster key changing).
	let agents: TeamSnapshot['agents'] = [];
	const get = (id: string): HTMLElement => {
		const node = document.getElementById(id);
		if (!node) throw new Error(`Missing room element ${id}`);
		return node;
	};
	const room = get('room');
	const showHalt = setupCommunicationHalt();
	const messages = get('room-messages');
	// Only a reader actually at the bottom follows new posts. The allowance is sub-pixel rounding,
	// not a reading margin: at 60 px a reader a line or two up was pulled down by every arrival
	// (Phillip #44366; test/room-follow-window.test.ts).
	const atBottom = (): boolean =>
		messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 2;
	// Whether the reader is following the conversation. Only scrolling changes it: content growing
	// under a pinned log does not, so an image that sizes itself late can still re-pin, and one that
	// arrives while the reader is up among older messages leaves them there.
	let following = true;
	messages.addEventListener('scroll', () => {
		following = atBottom();
	});
	const keepFollowing = (): void => {
		if (following) messages.scrollTop = messages.scrollHeight;
	};
	const badge = get('room-unread');
	const error = get('room-error');
	const report = (message: string): void => {
		error.textContent = message;
		error.hidden = false;
	};
	// Never while browsing: Older and a jump place the reader themselves, then redraw (Roger #93085).
	// `history` is only read when a redraw runs, after setup.
	const place = setupRoomReadPlace(messages, badge, report, () => {
		if (!history.isBrowsing()) keepFollowing();
	});
	const bookmarks = setupRoomBookmarks(messages, report);
	setupCollapseToggle(get('room-collapse-toggle') as HTMLButtonElement, messages, report);
	const input = get('room-text') as HTMLTextAreaElement;
	let linkNote = '';
	const showLinkNote = (text: string): void => {
		// An open that worked clears only what a link wrote, never a failed send or another message.
		if (!text && error.textContent !== linkNote) return;
		linkNote = text;
		error.textContent = text;
		error.hidden = !text;
	};
	const openers = roomLinkOpeners((cause) => {
		showLinkNote(readableError(cause));
		reportFault({ level: 'error', source: 'room.link', text: faultText(cause) });
	}, showLinkNote);
	const renderText = (node: HTMLElement, text: string): void => {
		renderRoomLinks(node, text, names.text, openers);
		linkReferences(node);
	};
	setupRoomReferences(messages, renderText);
	const remember = setupComposerHistory(input);
	input.title =
		'Up on the first line recalls sent messages; Down on the last line restores your draft. Last 50 entries.';
	const attachments = roomAttachments(input, error);
	setupMacroBar(get('room-quick-replies'), (text, send) => {
		input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
		input.dispatchEvent(new Event('input', { bubbles: true }));
		input.focus();
		if (send) (get('room-form') as HTMLFormElement).requestSubmit();
	});
	const button = get('room-send') as HTMLButtonElement;
	input.addEventListener('keydown', (event) => {
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
		event.preventDefault();
		if (!event.repeat && !button.disabled)
			(get('room-form') as HTMLFormElement).requestSubmit();
	});
	let cursor = 0;
	let initialized = false;
	let pending = false;
	let replyTo: number | null = null;
	const replyLists = setupRoomReplyLists(
		messages,
		report,
		() => {
			if (!history.isBrowsing()) keepFollowing();
		},
		(item, decision) => markDecided(item, decision, renderText),
	);
	const selectReply = (id: number | null): void => {
		replyTo = id;
		get('room-reply').hidden = id === null;
		document.querySelector('.room-reply-target')?.classList.remove('room-reply-target');
		const target = id === null ? null : document.getElementById(`room-message-${id}`);
		target?.classList.add('room-reply-target');
		const label = get('room-reply').querySelector('span');
		if (!label) return;
		const author = target?.querySelector('strong')?.textContent ?? '';
		const excerpt = (target?.querySelector('p')?.textContent ?? '').replace(/\s+/g, ' ').trim();
		label.textContent =
			author === ''
				? `Replying to #${id}`
				: `Replying to ${author} #${id}: ${excerpt.slice(0, 60)}${excerpt.length > 60 ? '…' : ''}`;
	};
	const show = (open: boolean): void => {
		if (!open && !room.hidden) place.captureLeave();
		room.hidden = !open;
		document.body.classList.toggle('room-open', open);
		get('room-toggle').setAttribute('aria-expanded', String(open));
		if (open) {
			// The panel is hidden until this runs, and a hidden element has no scroll box, so every
			// scroll-to-bottom that refresh performed while messages were arriving was a no-op that
			// left scrollTop at zero. Without this the room opens on the oldest retained message and
			// the operator scrolls past the rest to reach the conversation they came to read.
			// Reading scrollHeight after unhiding forces the layout the assignment needs.
			if (!history.isBrowsing() && !place.returnToLeftOff())
				messages.scrollTop = messages.scrollHeight;
			void replyLists.sync(cursor);
			input.focus();
		} else get('room-toggle').focus();
	};
	get('room-toggle').addEventListener('click', () => show(room.hidden === true));
	get('room-close').addEventListener('click', () => show(false));
	window.addEventListener('blur', () => {
		if (!room.hidden) place.captureLeave();
	});
	// Reply in the window that shows one message on its own, wherever that was opened from.
	document.addEventListener('room-reply-to', (event) => {
		const id = (event as CustomEvent<unknown>).detail;
		if (typeof id !== 'number') return;
		selectReply(id);
		if (room.hidden) show(true);
		else input.focus();
	});
	get('room-cancel-reply').addEventListener('click', () => selectReply(null));
	const { append, refold } = roomMessageAppender({
		messages,
		error,
		styleSender: (node, id, human) => names.sender(node, id, human),
		renderText,
		recipients: (text) => recipients(text),
		replyTo: (id) => {
			selectReply(id);
			input.focus();
		},
		findAgent: (slug) => agents.find((agent) => agent.slug === slug),
		copy: (text) => window.team.operatorCopy(text),
		reportCopyError: (cause) => {
			error.textContent = `Not copied. ${readableError(cause)}`;
			error.hidden = false;
			reportFault({ level: 'error', source: 'room.copy', text: faultText(cause) });
		},
		markRead: place.markButton,
		markBookmark: bookmarks.control,
		refresh: () => refresh(),
		keepFollowing,
	});
	const history = setupRoomHistory(
		messages,
		get,
		append,
		() => {
			place.redraw();
			void replyLists.sync(cursor);
		},
		() => cursor,
		() => pending,
		() => {
			initialized = false;
			void refresh();
		},
		report,
	);
	setupRoomAutoRead(messages, place, history.isBrowsing);
	const refresh = async (): Promise<void> => {
		if (pending) return;
		pending = true;
		const arrived: LocalEvent[] = [];
		try {
			if (!initialized) {
				cursor = await window.team.roomTail();
				initialized = true;
			}
			let more = true;
			while (more) {
				const page = await window.team.roomRead(cursor);
				for (const event of page.events) {
					if (!history.isBrowsing()) append(event);
					arrived.push(event);
				}
				cursor = page.nextCursor;
				more = page.more;
				const state = page.paused
					? 'Halted. Agents can read; sending resumes when you say proceed.'
					: 'Everyone shares this conversation.';
				if (get('room-state').textContent !== state) get('room-state').textContent = state;
				showHalt(page.communication);
			}
			if (arrived.length > 0) void place.readOwnPosts(arrived);
			void bookmarks.poll(cursor, arrived);
			if (arrived.length > 0 && !history.isBrowsing()) place.redraw();
			// `following` as it stands now, not as it stood before the reads: a reader who scrolled up
			// while a read was in flight is not pulled back down (Roger #44445).
			if (following && !history.isBrowsing()) messages.scrollTop = messages.scrollHeight;
		} catch (cause: unknown) {
			error.textContent = readableError(cause);
			error.hidden = false;
			reportFault({ level: 'error', source: 'room.read', text: faultText(cause) });
		} finally {
			pending = false;
			// After `pending` clears, not inside the try: the history buttons read it as "busy", so
			// updating them there disabled Latest on every 1 s poll and left a reader browsing an
			// old page with no way back to the live Room (Phillip #44950).
			history.updateHead();
			if (!room.hidden) void replyLists.sync(cursor);
		}
	};
	get('room-form').addEventListener('submit', (event) => {
		event.preventDefault();
		if (
			button.disabled ||
			attachments.loading() ||
			(!input.value.trim() && !attachments.value())
		)
			return;
		button.disabled = true;
		attachments.lock(true);
		error.hidden = true;
		const sentText = input.value;
		void window.team
			.roomSend(sentText, replyTo, attachments.value())
			.then(async () => {
				remember(sentText);
				input.value = '';
				attachments.clear();
				selectReply(null);
				await refresh();
				messages.scrollTop = messages.scrollHeight;
			})
			.catch((cause: unknown) => {
				error.textContent = `Message not confirmed. Check the room before retrying. ${readableError(cause)}`;
				error.hidden = false;
				reportFault({ level: 'error', source: 'room.send', text: faultText(cause) });
			})
			.finally(() => {
				button.disabled = false;
				attachments.lock(false);
			});
	});
	const timer = setInterval(() => {
		void refresh();
	}, 1000);
	window.addEventListener('beforeunload', () => {
		if (!room.hidden) place.captureLeave();
		clearInterval(timer);
	});
	return (snapshot) => {
		bookmarks.selectTeam(snapshot.team);
		replyLists.selectTeam(snapshot.team);
		void place.selectTeam(snapshot.team).then(() => {
			if (!initialized) void refresh();
		});
		agents = snapshot.agents;
		const key = JSON.stringify([
			snapshot.agents.map(({ name, slug }) => ({ name, slug })),
			snapshot.operator,
		]);
		if (key === rosterKey) return;
		rosterKey = key;
		names = roomNames(snapshot.agents, snapshot.operator);
		bookmarks.setNames(snapshot.agents, snapshot.operator);
		recipients = roomFoldRecipients(snapshot.agents);
		for (const text of messages.querySelectorAll('p')) renderText(text, text.textContent);
		refold();
	};
}
