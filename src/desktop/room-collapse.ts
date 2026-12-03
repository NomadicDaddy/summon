import type { LocalEvent } from '../local-room.ts';

import { addressableText } from '../room-address.ts';

/**
 * The Room's "collapse others' posts" view (Phillip #67393, #67408): a teammate's or the CLI's
 * post addressed to teammates, but not to the operator or the whole team, folds to its header
 * line and the names it is addressed to. Posts with no mention stay open, as do the operator's
 * own posts, questions and approvals, "for you" posts and replies to the operator's posts.
 *
 * Which teammates a post addresses is read the way Summon reads it (`addressableText`), so a name
 * inside code, a quote or quoted text addresses nobody (Morticia #67874, Roger #67877). The
 * operator's names and the whole-team and group addresses keep a post open wherever they appear in
 * the body, quoted or not, as #67393 asked (Morticia #67886; groups, Phillip in console).
 */

const MENTION = /(?<![\w@])@([a-z0-9][a-z0-9._-]*)/giu;
/** Anywhere in the body, these keep a post open. */
const KEEP_OPEN = new Set(['operator', 'phillip', 'all', 'online', 'offline']);
const COLLAPSE_STORAGE_KEY = 'summon.room.collapseOthers';

/** The names a post @mentions, lower-cased, in first-seen order, without trailing punctuation. */
export function mentionsIn(text: string): string[] {
	const names: string[] = [];
	for (const match of text.matchAll(MENTION)) {
		const name = (match[1] ?? '').toLowerCase().replace(/[._-]+$/u, '');
		if (name && !names.includes(name)) names.push(name);
	}
	return names;
}

/**
 * The names a post would fold to, or null when it stays open. `replyToOperator` is whether the
 * post it replies to is the operator's; undefined, when that post isn't loaded, keeps it open.
 */
export function collapsibleTo(
	event: Pick<LocalEvent, 'question' | 'replyTo' | 'sender' | 'text'>,
	replyToOperator: boolean | undefined,
	forUser: boolean,
	recipients: (text: string) => string[],
): string[] | null {
	if (event.sender.kind === 'user' || event.question || forUser) return null;
	if (event.replyTo !== null && replyToOperator !== false) return null;
	if (mentionsIn(event.text).some((name) => KEEP_OPEN.has(name))) return null;
	const names = recipients(addressableText(event.text));
	return names.length ? names : null;
}

/**
 * Refresh a drawn post's fold control without replacing the post or forgetting that it was opened.
 */
function syncFoldControl(item: HTMLElement, names: readonly string[] | null): void {
	const existing = item.querySelector<HTMLButtonElement>(':scope > .room-collapse-target');
	item.classList.toggle('room-collapsible', names !== null);
	if (!names) {
		existing?.remove();
		return;
	}
	const toggle = existing ?? document.createElement('button');
	const label = `→ ${names.map((name) => `@${name}`).join(' ')}`;
	if (toggle.textContent !== label) toggle.textContent = label;
	toggle.setAttribute('aria-expanded', String(item.classList.contains('room-expanded')));
	if (existing) return;
	toggle.type = 'button';
	toggle.className = 'room-collapse-target';
	item.insertBefore(toggle, item.querySelector(':scope > p'));
}

/** Folds a drawn post when it is for others; the post it replies to is looked up on screen. */
export function foldIfForOthers(
	item: HTMLElement,
	event: LocalEvent,
	recipients: (text: string) => string[],
): void {
	const target =
		event.replyTo === null ? null : document.getElementById(`room-message-${event.replyTo}`);
	// An operator approval is drawn as an anchor inside the post it approves; a reply to it is a
	// reply to the operator (Roger #67877).
	const replyToOperator = target
		? target.classList.contains('user') || target.classList.contains('room-reaction-anchor')
		: undefined;
	const names = collapsibleTo(
		event,
		replyToOperator,
		item.classList.contains('room-for-user'),
		recipients,
	);
	syncFoldControl(item, names);
}

/** The header switch: on or off at once, kept for this window in local preferences. */
export function setupCollapseToggle(
	button: HTMLButtonElement,
	messages: HTMLElement,
	onSaveFailed: (text: string) => void,
): void {
	const apply = (on: boolean): void => {
		messages.classList.toggle('room-collapse-on', on);
		button.setAttribute('aria-pressed', String(on));
	};
	messages.addEventListener('click', ({ target }) => {
		if (!(target instanceof Element) || !messages.classList.contains('room-collapse-on'))
			return;
		const item = target.closest<HTMLElement>('.room-collapsible');
		if (item?.parentElement !== messages) return;
		const toggle = item.querySelector<HTMLButtonElement>(':scope > .room-collapse-target');
		if (!toggle) return;
		const open = item.classList.contains('room-expanded');
		if (open && !toggle.contains(target)) return;
		item.classList.toggle('room-expanded', !open);
		toggle.setAttribute('aria-expanded', String(!open));
	});
	let on = false;
	try {
		on = localStorage.getItem(COLLAPSE_STORAGE_KEY) === 'true';
	} catch {
		// Keep every post open when local preferences cannot be read.
	}
	apply(on);
	button.addEventListener('click', () => {
		const next = button.getAttribute('aria-pressed') !== 'true';
		apply(next);
		try {
			localStorage.setItem(COLLAPSE_STORAGE_KEY, String(next));
		} catch {
			onSaveFailed('Collapsing changed for this window but could not be saved.');
		}
	});
}
