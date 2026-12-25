import type { TeamSnapshot } from '../../src/desktop/types.ts';
import type { LocalEvent } from '../../src/local-room.ts';

import { setupRoom } from '../../src/desktop/room.ts';
import { DEFAULT_OPERATOR_IDENTITY } from '../../src/operator-identity-model.ts';

// Readable history is #11 to #460, so #5 lies before it and #999 is past it. The Room opens on the
// last 300 (#161 to #460), so #20 is older than the loaded tail. #300's first line is markup.
const events: LocalEvent[] = Array.from({ length: 450 }, (_, index) => {
	const id = index + 11;
	return {
		id,
		at: '2026-11-12T00:00:00.000Z',
		sender: id === 100 ? { kind: 'user', id: 'operator' } : { kind: 'agent', id: 'fixture' },
		text:
			id === 300
				? '<b>bold</b> & <img src=x onerror="document.title=\'INJECTED\'">\nSecond line'
				: `Fixture post ${id}`,
		replyTo: null,
		source: 'local',
	};
});

// No left-off place yet, so the Room first opens on its live tail (#161 to #460) rather than
// jumping to a saved place; after the reload the test returns to the tail with Latest.
if (localStorage.getItem('room-read-place:default') === null)
	localStorage.setItem(
		'room-read-place:default',
		JSON.stringify({ readThrough: 400, leftAt: null }),
	);
if (localStorage.getItem('room-bookmarks:default') === null)
	localStorage.setItem(
		'room-bookmarks:default',
		JSON.stringify([
			{ id: 5, at: '2026-11-01T00:00:00.000Z' },
			{ id: 999, at: '2026-11-01T00:00:01.000Z' },
		]),
	);
const bridge = {
	roomTail: () => Promise.resolve(160),
	// With `readDelay` set, each read waits that long with `readInFlight` true, so the test can
	// press Jump while a Room refresh is provably in flight (Roger F1 on 72295fa).
	roomRead: async (after: number) => {
		const control = window as unknown as { readDelay?: number; readInFlight?: boolean };
		if (control.readDelay) {
			control.readInFlight = true;
			await new Promise((resolve) => setTimeout(resolve, control.readDelay));
			control.readInFlight = false;
		}
		const page = events.filter((event) => event.id > after).slice(0, 20);
		return {
			events: page,
			nextCursor: page.at(-1)?.id ?? after,
			more: (events.at(-1)?.id ?? 0) > (page.at(-1)?.id ?? after),
			paused: false,
			communication: { paused: false, changedAt: 0, attribution: null },
		};
	},
	// With `beforeDelay` set, each history page answers that late, so a jump can wait on an Older
	// load still in flight (Roger #65194).
	roomBefore: async (before: number) => {
		const control = window as unknown as {
			beforeDelay?: number;
			beforeFailure?: { cursor: number; remaining: number };
		};
		if (control.beforeDelay)
			await new Promise((resolve) => setTimeout(resolve, control.beforeDelay));
		const failure = control.beforeFailure;
		if (failure?.cursor === before && --failure.remaining === 0) {
			delete control.beforeFailure;
			throw new Error('Fixture history unavailable.');
		}
		const prior = events.filter((event) => event.id < before);
		const page = prior.slice(-20);
		return {
			events: page,
			nextBefore: page[0]?.id ?? before,
			more: prior.length > page.length,
		};
	},
	roomReplies: () => Promise.resolve({}),
	roomUnread: (after: number) =>
		Promise.resolve({
			firstUnread: after < 460 ? after + 1 : null,
			unread: Math.max(0, 460 - after),
			known: after >= 10 && after <= 460,
		}),
	roomSend: () => Promise.resolve(events[0]),
	onImagePaste: () => undefined,
	macros: () => Promise.resolve([]),
};
Object.assign(window, {
	team: bridge,
	appendBookmarkCountMention: () => {
		const id = (events.at(-1)?.id ?? 0) + 1;
		events.push({
			id,
			at: '2026-12-06T00:00:00.000Z',
			sender: { kind: 'agent', id: 'fixture' },
			text: 'Hi @operator',
			replyTo: null,
			source: 'local',
		});
		return id;
	},
	appendBookmarkFixtures: () => {
		const tail = [
			{
				id: 461,
				text: 'Hi @operator',
				replyTo: 100,
				sender: { kind: 'agent', id: 'fixture' },
			},
			{
				id: 462,
				text: 'My new post',
				replyTo: 100,
				sender: { kind: 'user', id: 'operator' },
			},
		] as const;
		events.push(
			...tail.map((event) => ({
				...event,
				at:
					event.id === 461
						? new Date(Date.now() + 1000).toISOString()
						: '2026-12-05T00:00:00.000Z',
				source: 'local',
			})),
		);
	},
});
const update = setupRoom();
const selectTeam = (team: string | undefined): void => {
	update({ agents: [], operator: DEFAULT_OPERATOR_IDENTITY, team } as unknown as TeamSnapshot);
};
Object.assign(window, { selectBookmarkFixtureTeam: selectTeam });
selectTeam(undefined);
document.title = 'ROOM_BOOKMARKS_READY';
