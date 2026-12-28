import type { RoomReply } from '../local-room-replies.ts';
import type { LocalEvent } from '../local-room.ts';
import type { JumpRequest } from './room-history-place.ts';

import { readableError } from './ipc-error.ts';

const visibleLimit = 5;

export interface RoomReplyLists {
	selectTeam: (team: string | undefined) => void;
	sync: (head: number) => Promise<void>;
}

/** The links to each drawn message's direct replies, kept current as replies arrive. */
export function setupRoomReplyLists(
	messages: HTMLElement,
	report: (message: string) => void,
	afterRender: () => void,
	decided: (item: HTMLElement, decision: LocalEvent) => void,
): RoomReplyLists {
	let team: string | undefined;
	let generation = 0;
	let settled: string | undefined;
	let pending = false;
	const rendered = new WeakMap<HTMLElement, string>();
	let latestJump = 0;
	const jump = (id: number): void => {
		const mine = ++latestJump;
		const detail: JumpRequest = {
			id,
			onScreen: true,
			settle: (error) => {
				// A later click replaced this jump and reports its own outcome.
				if (mine !== latestJump) return;
				if (error) {
					report(`Room reply #${id} could not be opened: ${error.message}`);
					return;
				}
				messages
					.querySelector('.room-reference-target')
					?.classList.remove('room-reference-target');
				document
					.getElementById(`room-message-${id}`)
					?.classList.add('room-reference-target');
			},
		};
		messages.dispatchEvent(new CustomEvent('room-place-jump', { detail }));
	};

	const renderLinks = (row: HTMLElement, replies: readonly RoomReply[]): void => {
		const focused = document.activeElement;
		const focusHref = row.contains(focused) ? focused?.getAttribute('href') : null;
		const restoreToggle = row.contains(focused) && focused instanceof HTMLButtonElement;
		const expanded = row.dataset.expanded === 'true';
		const shown = expanded ? replies : replies.slice(0, visibleLimit);
		row.replaceChildren('Replies:');
		for (const { id, sender } of shown) {
			const link = document.createElement('a');
			link.href = `#room-message-${id}`;
			link.textContent = `#${id}`;
			link.title = `#${id} from ${sender.kind === 'user' ? 'You' : sender.id}`;
			link.setAttribute('aria-label', link.title);
			link.addEventListener('click', (event) => {
				event.preventDefault();
				jump(id);
			});
			row.append(link);
			if (link.getAttribute('href') === focusHref) link.focus({ preventScroll: true });
		}
		if (replies.length <= visibleLimit) return;
		const more = document.createElement('button');
		more.type = 'button';
		more.textContent = expanded ? 'Show first five' : `+${replies.length - visibleLimit} more`;
		more.setAttribute('aria-expanded', String(expanded));
		more.addEventListener('click', () => {
			row.dataset.expanded = String(!expanded);
			renderLinks(row, replies);
			afterRender();
		});
		row.append(more);
		if (restoreToggle) more.focus({ preventScroll: true });
	};

	const render = (item: HTMLElement, replies: readonly RoomReply[]): boolean => {
		const signature = JSON.stringify(replies);
		if (rendered.get(item) === signature) return false;
		rendered.set(item, signature);
		const decision = replies.find((reply) => reply.decision)?.decision;
		if (decision) decided(item, decision);
		const existing = item.querySelector<HTMLElement>(':scope > .room-reply-list');
		if (replies.length === 0) {
			existing?.remove();
			return existing !== null;
		}
		const row = existing ?? document.createElement('span');
		row.className = 'room-reply-list';
		if (!existing) {
			const action = item.querySelector(':scope > button:last-of-type');
			if (action) action.after(row);
			else item.append(row);
		}
		renderLinks(row, replies);
		return true;
	};

	return {
		selectTeam: (name: string | undefined): void => {
			if (team === name) return;
			team = name;
			generation++;
			settled = undefined;
			for (const item of messages.querySelectorAll<HTMLElement>('article[data-room-id]')) {
				rendered.delete(item);
				item.querySelector(':scope > .room-reply-list')?.remove();
			}
		},
		sync: async (head: number): Promise<void> => {
			if (pending) return;
			const items = [...messages.querySelectorAll<HTMLElement>('article[data-room-id]')];
			const ids = items.map((item) => Number(item.dataset.roomId));
			const key = `${head}:${ids.join(',')}`;
			if (ids.length === 0 || (key === settled && items.every((item) => rendered.has(item))))
				return;
			const selected = generation;
			pending = true;
			try {
				const replies = await window.team.roomReplies(ids);
				if (selected !== generation) return;
				let changed = false;
				for (const item of items) {
					if (!messages.contains(item)) continue;
					if (render(item, replies[Number(item.dataset.roomId)] ?? [])) changed = true;
				}
				settled = key;
				if (changed) afterRender();
			} catch (cause: unknown) {
				if (selected === generation)
					report(`Could not read Room replies: ${readableError(cause)}`);
			} finally {
				pending = false;
			}
		},
	};
}
