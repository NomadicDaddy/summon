import type { TeamSnapshot } from '../../src/desktop/types.ts';
import type { LocalEvent } from '../../src/local-room.ts';

import { setupRoom } from '../../src/desktop/room.ts';

// Three posts through the normal Room entry point: one names a file with a line suffix, one names a
// Win32 device the main process refuses, and one a script it only shows in its folder. The bridge records what the Room asks to open and
// answers the device name with the refusal text the main-process boundary gives.
const post = (id: number, text: string): LocalEvent => ({
	id,
	at: '2026-11-22T00:00:00.000Z',
	sender: { kind: 'agent', id: 'fixture' },
	text,
	replyTo: null,
	source: 'local',
});
const events = [
	post(1, 'Notes are in C:\\fixture\\notes.txt:12, see #1 and https://example.test/a.'),
	post(2, 'Do not open C:\\fixture\\CON.txt please.'),
	post(3, 'Run C:\\fixture\\tool.cmd yourself.'),
];
const opened: string[] = [];
const bridge = {
	roomTail: () => Promise.resolve(0),
	roomRead: (after: number) => {
		const page = events.filter((event) => event.id > after);
		return Promise.resolve({
			events: page,
			nextCursor: page.at(-1)?.id ?? after,
			more: false,
			paused: false,
			communication: { paused: false, changedAt: 0, attribution: null },
		});
	},
	roomBefore: (before: number) =>
		Promise.resolve({ events: [], nextBefore: before, more: false }),
	roomReplies: () => Promise.resolve({}),
	roomUnread: () => Promise.resolve({ firstUnread: null, unread: 0, known: true }),
	roomSend: () => Promise.resolve(events[0]),
	onImagePaste: () => undefined,
	macros: () => Promise.resolve([]),
	openRoomUrl: () => Promise.resolve(),
	openRoomFile: (path: string) => {
		opened.push(path);
		return path.endsWith('CON.txt')
			? Promise.reject(new Error(`Cannot open ${path}: CON.txt is a Windows device name.`))
			: Promise.resolve(path.endsWith('.cmd') ? 'not-opened-here' : 'opened');
	},
};
Object.assign(window, { team: bridge, roomFileOpened: opened });
const update = setupRoom();
update({ agents: [], operator: null, team: undefined } as unknown as TeamSnapshot);
document.title = 'ROOM_FILE_LINKS_READY';
