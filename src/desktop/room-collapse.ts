import type { LocalEvent } from '../local-room.ts';

import { addressableText } from '../room-address.ts';

/**
 * The Room's "collapse others' posts" view (Phillip #67393, #67408): a teammate's or the CLI's
 * post addressed to teammates, but not to the operator or the whole team, folds to its header
 * line and the names it is addressed to. Posts with no mention stay open, as do the operator's
 * own posts, questions and approvals, "for you" posts and replies to the operator's posts.
 *
 * Who a post addresses is read the way Summon reads it (`addressableText`), so a name inside code,
 * a quote or quoted text addresses nobody (Morticia #67874, Roger #67877). The operator's own name
 * keeps a post open wherever it appears in the body, as #67393 asked, even quoted.
 */

const MENTION = /(?<![\w@])@([a-z0-9][a-z0-9._-]*)/giu;
/** The operator's names: anywhere in the body, they keep a post open. */
const OPERATOR = new Set(['operator', 'phillip']);
/** Whole-team and group addresses: addressed, they keep a post open (Phillip, in console). */
const EVERYONE = new Set(['all', 'online', 'offline']);
export const COLLAPSE_STORAGE_KEY = 'summon.room.collapseOthers';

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
): string[] | null {
	if (event.sender.kind === 'user' || event.question || forUser) return null;
	if (event.replyTo !== null && replyToOperator !== false) return null;
	if (mentionsIn(event.text).some((name) => OPERATOR.has(name))) return null;
	const names = mentionsIn(addressableText(event.text));
	if (!names.length || names.some((name) => EVERYONE.has(name))) return null;
	return names;
}

/**
 * Marks a drawn post as foldable and adds its "→ @names" control after the header. The fold
 * itself is CSS, keyed on the message list's `room-collapse-on` class, so turning the view on or
 * off redraws nothing. Clicking a folded post, or its control, opens it; the control closes it.
 */
export function markCollapsible(item: HTMLElement, names: readonly string[]): void {
	item.classList.add('room-collapsible');
	const toggle = document.createElement('button');
	toggle.type = 'button';
	toggle.className = 'room-collapse-target';
	toggle.textContent = `→ ${names.map((name) => `@${name}`).join(' ')}`;
	toggle.setAttribute('aria-expanded', 'false');
	const set = (open: boolean): void => {
		item.classList.toggle('room-expanded', open);
		toggle.setAttribute('aria-expanded', String(open));
	};
	toggle.addEventListener('click', (click) => {
		click.stopPropagation();
		set(!item.classList.contains('room-expanded'));
	});
	item.addEventListener('click', () => {
		if (!item.classList.contains('room-expanded') && isCollapsedView(item)) set(true);
	});
	const header = item.querySelector(':scope > p');
	item.insertBefore(toggle, header);
}

/** Folds a drawn post when it is for others; the post it replies to is looked up on screen. */
export function foldIfForOthers(item: HTMLElement, event: LocalEvent): void {
	const target =
		event.replyTo === null ? null : document.getElementById(`room-message-${event.replyTo}`);
	// An operator approval is drawn as an anchor inside the post it approves; a reply to it is a
	// reply to the operator (Roger #67877).
	const replyToOperator = target
		? target.classList.contains('user') || target.classList.contains('room-reaction-anchor')
		: undefined;
	const names = collapsibleTo(event, replyToOperator, item.classList.contains('room-for-user'));
	if (names) markCollapsible(item, names);
}

const isCollapsedView = (item: HTMLElement): boolean =>
	item.parentElement?.classList.contains('room-collapse-on') === true;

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
