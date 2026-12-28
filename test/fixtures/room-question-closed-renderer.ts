import type { LocalEvent } from '../../src/local-room.ts';

import { element } from '../../src/desktop/required-element.ts';
import { setupRoom } from '../../src/desktop/room.ts';
import { DEFAULT_OPERATOR_IDENTITY } from '../../src/operator-identity-model.ts';

/*
 * Questions that were taken back, in the Room itself. #1 withdrawn, #3 settled, #5 withdrawn and
 * replaced by #6. #8 and #9 are taken back only once the operator has begun to answer them: #8 by a
 * click that comes too late, #9 while something is typed in its field. #10 was answered.
 */
const now = Date.now();
const APPROVAL = { kind: 'approval' as const, choices: ['Yes', 'No'], allowFreeform: false };
const CHOICE = { kind: 'question' as const, choices: ['Today', 'Tomorrow'], allowFreeform: true };
const post = (id: number, text: string, more: Partial<LocalEvent> = {}): LocalEvent => ({
	id,
	at: new Date(now).toISOString(),
	sender: { kind: 'agent', id: 'edgar' },
	text,
	replyTo: null,
	source: 'local',
	...more,
});
const closing = (
	id: number,
	questionId: number,
	kind: 'settled' | 'withdrawn',
	text: string,
	more: Partial<LocalEvent> & { replacedBy?: number } = {},
): LocalEvent => {
	const { replacedBy, ...rest } = more;
	return post(id, text, {
		closing: { questionId, kind, ...(replacedBy ? { replacedBy } : {}) },
		replyTo: questionId,
		...rest,
	});
};
const events = [
	post(1, 'May I publish version 1.2.0?', { question: APPROVAL }),
	closing(2, 1, 'withdrawn', 'The version has a fault.'),
	post(3, 'When shall I deploy?', { question: CHOICE }),
	closing(4, 3, 'settled', "Answered in Steward's window.", {
		at: '2026-01-05T17:12:00.000Z',
		sender: { kind: 'agent', id: 'steward' },
	}),
	post(5, 'May I publish version 1.2.1?', { question: APPROVAL }),
	post(6, 'May I publish version 1.2.2?', { question: APPROVAL }),
	closing(7, 5, 'withdrawn', 'A newer version is ready.', { replacedBy: 6 }),
	post(8, 'May I restart the server?', { question: APPROVAL }),
	post(9, 'What shall I call it?', { question: CHOICE }),
	post(10, 'May I update the guide?', { question: APPROVAL }),
	post(11, 'Yes', {
		answer: { questionId: 10, choice: 0 },
		replyTo: 10,
		sender: { kind: 'user', id: 'operator' },
	}),
];
const team = {
	macros: () => Promise.resolve([]),
	onImagePaste: () => undefined,
	roomAnswer: () => {
		events.push(closing(12, 8, 'withdrawn', 'It restarted by itself.'));
		return Promise.reject(new Error('This question has been withdrawn by edgar in #12'));
	},
	roomRead: (after: number) => {
		const page = events.filter(({ id }) => id > after);
		return Promise.resolve({
			communication: { attribution: null, changedAt: 0, paused: false },
			events: page,
			more: false,
			nextCursor: page.at(-1)?.id ?? after,
			paused: false,
		});
	},
	roomReplies: (ids: number[]) =>
		Promise.resolve(
			Object.fromEntries(
				ids.map((id) => [
					id,
					events
						.filter(({ replyTo }) => replyTo === id)
						.map((event) => ({
							id: event.id,
							sender: event.sender,
							...(event.closing || event.answer ? { decision: event } : {}),
						})),
				]),
			),
		),
	roomTail: () => Promise.resolve(0),
	roomUnread: () => Promise.resolve({ firstUnread: 1, known: true, unread: 0 }),
};
Object.defineProperty(window, 'team', { value: team });
const update = setupRoom();
const roster = {
	agents: [],
	operator: DEFAULT_OPERATOR_IDENTITY,
	team: undefined,
} as unknown as Parameters<typeof update>[0];
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 80));

function seen(id: number) {
	const card = element(`room-message-${id}`);
	const gold = getComputedStyle(element('room-message-6'));
	const style = getComputedStyle(card);
	return {
		controls: [
			...card.querySelectorAll('.room-question-controls :is(button, input, legend)'),
		].map((node) =>
			node instanceof HTMLInputElement ? `${node.value}|${node.readOnly}` : node.textContent,
		),
		focused: document.activeElement === card,
		gold: style.backgroundColor === gold.backgroundColor,
		heading: card.querySelector('h3')?.textContent,
		links: [...card.querySelectorAll('.room-question-status a')].map((a) => a.textContent),
		status: [...card.querySelectorAll('.room-question-status > div')].map(({ textContent }) =>
			textContent.replace(/\d{1,2}:\d{2}(\s[AP]M)?/u, 'TIME'),
		),
	};
}

async function measure(): Promise<void> {
	if (element('room').hidden) element('room-toggle').click();
	update(roster);
	await settled();
	const field = element('room-message-9').querySelector('input');
	if (!field) throw new Error('No field to type in');
	field.value = 'Compass';
	field.focus();
	const late = element('room-message-8').querySelector('button');
	late?.focus();
	late?.click();
	await settled();
	const refused = seen(8);
	events.push(closing(13, 9, 'withdrawn', 'It has a name now.'));
	// The Room asks for new posts once a second.
	for (let tries = 0; tries < 40 && !document.getElementById('room-message-13'); tries++)
		await settled();
	const cards = Object.fromEntries([1, 3, 5, 9, 10].map((id) => [id, seen(id)]));
	// The late notice must outlive the Room's own next look at the same withdrawal.
	const kept = seen(8).status;
	element('room-message-1').scrollIntoView();
	document.title = `ROOM_CLOSED ${JSON.stringify({ cards, height: innerHeight, kept, refused, width: innerWidth })}`;
}
void measure();
