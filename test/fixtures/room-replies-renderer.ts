import type { RoomReplies } from '../../src/local-room-replies.ts';
import type { LocalEvent } from '../../src/local-room.ts';

import { setupRoom } from '../../src/desktop/room.ts';
import { DEFAULT_OPERATOR_IDENTITY } from '../../src/operator-identity-model.ts';
import { isRoomReaction } from '../../src/room-reaction-kind.ts';

// The Room opens on the last 300 posts (#61 to #360). #340 has no reply, #341 one, #342 three and
// the operator's thumbs-up, and #343 eight. #350 is itself a reply with a reply. #20 and its reply
// #70 are never on one history page.
const parents: Record<number, number> = { 70: 20, 345: 341, 349: 342, 358: 350 };
for (const id of [346, 347, 348]) parents[id] = 342;
for (let id = 350; id <= 357; id++) parents[id] = 343;
const post = (id: number, replyTo: number | null): LocalEvent => ({
	id,
	at: '2026-12-25T00:00:00.000Z',
	sender:
		id === 345 || id === 349
			? { kind: 'user', id: 'operator' }
			: { kind: 'agent', id: 'fixture' },
	text: id === 349 ? '👍' : `Fixture post ${id}`,
	replyTo,
	source: 'local',
});
const events = Array.from({ length: 360 }, (_, index) =>
	post(index + 1, parents[index + 1] ?? null),
);

// #301 onward is unread and never shown in one unbroken run, so auto-read leaves the marker alone.
localStorage.setItem('room-read-place:default', JSON.stringify({ readThrough: 300, leftAt: null }));
const page = (items: LocalEvent[], more: boolean) => ({ events: items, more });
Object.assign(window, {
	team: {
		roomTail: () => Promise.resolve(60),
		roomRead: (after: number) => {
			const items = events.filter((event) => event.id > after).slice(0, 20);
			const nextCursor = items.at(-1)?.id ?? after;
			return Promise.resolve({
				...page(items, events.length > nextCursor),
				nextCursor,
				paused: false,
				communication: { paused: false, changedAt: 0, attribution: null },
			});
		},
		roomBefore: (before: number) => {
			const prior = events.filter((event) => event.id < before);
			const items = prior.slice(-20);
			return Promise.resolve({
				...page(items, prior.length > items.length),
				nextBefore: items[0]?.id ?? before,
			});
		},
		roomReplies: (ids: number[]) => {
			if (Reflect.get(window, 'failReplies') === true)
				return Promise.reject(new Error('Fixture replies unavailable.'));
			const replies: RoomReplies = {};
			for (const event of events)
				if (event.replyTo !== null && ids.includes(event.replyTo) && !isRoomReaction(event))
					(replies[event.replyTo] ??= []).push({ id: event.id, sender: event.sender });
			return Promise.resolve(replies);
		},
		roomUnread: (after: number) =>
			Promise.resolve({ firstUnread: after + 1, unread: events.length - after, known: true }),
		roomSend: () => Promise.resolve(events[0]),
		onImagePaste: () => undefined,
		macros: () => Promise.resolve([]),
	},
	appendReply: (replyTo: number) => {
		events.push(post(events.length + 1, replyTo));
		return events.length;
	},
});
setupRoom()({
	agents: [],
	operator: DEFAULT_OPERATOR_IDENTITY,
	team: undefined,
} as unknown as Parameters<ReturnType<typeof setupRoom>>[0]);
document.title = 'ROOM_REPLIES_READY';
