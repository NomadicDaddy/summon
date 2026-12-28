import type { LocalEvent } from '../local-room.ts';
import type { TeamAgent } from './types.ts';

import { appendRoomActions } from './room-actions.ts';
import { appendRoomImage } from './room-attachments.ts';
import { foldIfForOthers } from './room-collapse.ts';
import { copyButton } from './room-copy.ts';
import { highlightRoomMessage } from './room-highlight.ts';
import { renderRoomQuestion } from './room-questions.ts';
import { attachReaction, isHumanReaction } from './room-reactions.ts';
import { linkReferences } from './room-references.ts';

interface RoomMessageControls {
	messages: HTMLElement;
	error: HTMLElement;
	styleSender: (node: HTMLElement, id: string, human: boolean) => void;
	renderText: (node: HTMLElement, text: string) => void;
	recipients: (text: string) => string[];
	replyTo: (id: number) => void;
	findAgent: (slug: string) => TeamAgent | undefined;
	copy: (text: string) => Promise<void>;
	reportCopyError: (cause: unknown) => void;
	markRead: (id: number) => HTMLButtonElement;
	markBookmark: (item: HTMLElement, event: LocalEvent) => void;
	refresh: () => Promise<void>;
	keepFollowing: () => void;
}

export function roomMessageAppender(controls: RoomMessageControls) {
	const {
		messages,
		error,
		styleSender,
		renderText,
		recipients,
		replyTo,
		findAgent,
		copy,
		reportCopyError,
		markRead,
		markBookmark,
		refresh,
		keepFollowing,
	} = controls;
	const drawn = new WeakMap<Element, LocalEvent>();
	const append = (event: LocalEvent, before?: Element | null): void => {
		if (document.getElementById(`room-message-${event.id}`)) return;
		// Drawn on the message it approves rather than as a post of its own. Falls through to an
		// ordinary post when that message is not on screen, because an approval must never vanish.
		if (isHumanReaction(event) && attachReaction(event)) return;
		const item = document.createElement('article');
		item.className = `room-message ${event.sender.kind}`;
		item.id = `room-message-${event.id}`;
		item.dataset.roomId = String(event.id);
		const sender = document.createElement('strong');
		sender.textContent = event.sender.kind === 'user' ? 'You' : event.sender.id;
		styleSender(sender, event.sender.id, event.sender.kind === 'user');
		const when = document.createElement('small');
		when.textContent = `${new Date(event.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · #${event.id}${event.source === 'local' ? '' : ' · Telegram'}`;
		const text = document.createElement('p');
		renderText(text, highlightRoomMessage(item, event));
		item.append(sender, when);
		if (event.replyTo !== null) {
			const context = document.createElement('small');
			context.textContent = `Reply to #${event.replyTo}`;
			linkReferences(context);
			item.append(context);
		}
		const reply = document.createElement('button');
		reply.className = 'room-message-reply';
		reply.textContent = 'Reply';
		reply.addEventListener('click', () => {
			replyTo(event.id);
		});
		// Every message can be copied, including your own and the CLI's; the approval and
		// re-explain actions below stay agent-only because they address the teammate.
		const copyControl = copyButton(event, findAgent, copy, reportCopyError);
		item.append(text, reply, copyControl, markRead(event.id));
		markBookmark(item, event);
		appendRoomActions(item, event, error, refresh);
		if (event.image) appendRoomImage(item, event.image, keepFollowing);
		renderRoomQuestion(item, event, renderText);
		foldIfForOthers(item, event, recipients);
		drawn.set(item, event);
		if (before) messages.insertBefore(item, before);
		else messages.append(item);
		while (messages.childElementCount > 300) {
			if (before) messages.lastElementChild?.remove();
			else messages.firstElementChild?.remove();
		}
	};
	const refold = (): void => {
		for (const item of messages.children) {
			const event = drawn.get(item);
			if (event && item instanceof HTMLElement) foldIfForOthers(item, event, recipients);
		}
	};
	return { append, refold };
}
