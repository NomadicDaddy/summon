import type { RoomFileOutcome } from './room-file-open.ts';

import { trimLinkTail } from './link-tail.ts';
import { roomFileLinks } from './room-file-links.ts';

export function externalRoomUrl(value: unknown): string {
	if (typeof value !== 'string') throw new Error('Invalid web link.');
	const url = new URL(value);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
		throw new Error('Only HTTP(S) links without credentials can be opened.');
	return url.href;
}

export function roomLinks(text: string): { index: number; label: string; url: string }[] {
	const links: { index: number; label: string; url: string }[] = [];
	for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/giu)) {
		const label = trimLinkTail(match[0]);
		try {
			links.push({ index: match.index, label, url: externalRoomUrl(label) });
		} catch {
			// Invalid or credential-bearing URLs stay plain text.
		}
	}
	return links;
}

const FILE_NOTES: Record<RoomFileOutcome, string> = {
	opened: '',
	'not-opened-here':
		'Shown in its folder. Summon does not open this type directly, because it could run.',
	'no-program':
		'Shown in its folder. Windows could not open it; it may have no program for this type.',
};

export interface RoomLinkOpeners {
	url: (url: string) => void;
	file: (path: string) => void;
}

/** Openers for the Team Window bridge. `note` gets the outcome of a file link, empty if it opened. */
export function roomLinkOpeners(
	failed: (cause: unknown) => void,
	note: (text: string) => void,
): RoomLinkOpeners {
	return {
		url: (url) => void window.team.openRoomUrl(url).catch(failed),
		file: (path) =>
			void window.team
				.openRoomFile(path)
				.then((outcome) => {
					note(FILE_NOTES[outcome]);
				})
				.catch(failed),
	};
}

interface Anchor {
	index: number;
	label: string;
	href: string;
	title: string;
	open: () => void;
}

/** Construct text and anchors, never HTML, keeping name decoration outside complete links. */
export function renderRoomLinks(
	node: HTMLElement,
	text: string,
	decorate: (node: HTMLElement, value: string) => void,
	open: RoomLinkOpeners,
): void {
	node.replaceChildren();
	const web = roomLinks(text);
	const anchors: Anchor[] = [
		...web.map((link) => ({
			index: link.index,
			label: link.label,
			href: link.url,
			title: 'Open in your browser',
			open: () => open.url(link.url),
		})),
		...roomFileLinks(text, web).map((link) => ({
			index: link.index,
			label: link.label,
			href: '#',
			title: 'Open, or show in its folder',
			open: () => open.file(link.path),
		})),
	].sort((a, b) => a.index - b.index);
	let offset = 0;
	const appendText = (value: string): void => {
		const span = document.createElement('span');
		decorate(span, value);
		node.append(...span.childNodes);
	};
	for (const anchor of anchors) {
		appendText(text.slice(offset, anchor.index));
		const link = document.createElement('a');
		link.href = anchor.href;
		link.textContent = anchor.label;
		link.title = anchor.title;
		link.addEventListener('click', (event) => {
			event.preventDefault();
			anchor.open();
		});
		node.append(link);
		offset = anchor.index + anchor.label.length;
	}
	appendText(text.slice(offset));
}
