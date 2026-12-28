import type { LocalEvent } from '../../src/local-room.ts';

import { element } from '../../src/desktop/required-element.ts';
import { setupRoom } from '../../src/desktop/room.ts';
import { DEFAULT_OPERATOR_IDENTITY } from '../../src/operator-identity-model.ts';

/*
 * Older posts opened on their own, as Pulse opens a question: the Room shows #300 onward. #20 and #21
 * are open approvals, #30 was answered with No in #31, and #40 is an ordinary post.
 */
const APPROVAL = { kind: 'approval' as const, choices: ['Yes', 'No'], allowFreeform: false };
const post = (id: number, more: Partial<LocalEvent> = {}): LocalEvent => ({
	id,
	at: '2026-12-26T12:20:15.000Z',
	sender: { kind: 'agent', id: 'edgar' },
	text: `Fixture post ${id}`,
	replyTo: null,
	source: 'local',
	...more,
});
const answerTo = (question: number, id: number, choice: number): LocalEvent =>
	post(id, {
		answer: { questionId: question, choice },
		replyTo: question,
		sender: { kind: 'user', id: 'operator' },
		text: APPROVAL.choices[choice] ?? '',
	});
const text =
	'May I raise the limit for the first page by 2 KB?\n\nThis is what the browser loads before you see anything. It is over by 0.05 KB.\n\nYes (I recommend it): the limit goes to 196.1 KB now.\n\nNo: the app stays as it is until I find something to take out.';
const events = Array.from({ length: 310 }, (_, index) => post(index + 1));
events[19] = post(20, { question: APPROVAL, text });
events[20] = post(21, { question: APPROVAL, text });
events[29] = post(30, { question: APPROVAL, text });
events[30] = answerTo(30, 31, 1);

const sent: unknown[] = [];
const team = {
	macros: () => Promise.resolve([]),
	onImagePaste: () => undefined,
	roomAnswer: (id: number, choice: number) => {
		sent.push({ answer: id, choice });
		const answer = answerTo(id, events.length + 1, choice);
		events.push(answer);
		return Promise.resolve(answer);
	},
	roomRead: (after: number) => {
		const page = events.filter(({ id }) => id > after).slice(0, 20);
		const nextCursor = page.at(-1)?.id ?? after;
		return Promise.resolve({
			communication: { attribution: null, changedAt: 0, paused: false },
			events: page,
			more: events.length > nextCursor,
			nextCursor,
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
						.map((event) => (event.answer ? { ...event, decision: event } : event)),
				]),
			),
		),
	roomSend: (body: string, replyTo: number | null) => {
		sent.push({ body, replyTo });
		return Promise.resolve(events[0]);
	},
	roomTail: () => Promise.resolve(299),
	roomUnread: (after: number) =>
		Promise.resolve({ firstUnread: after + 1, known: true, unread: 0 }),
};
Object.defineProperty(window, 'team', { value: team });
setupRoom()({
	agents: [],
	operator: DEFAULT_OPERATOR_IDENTITY,
	team: undefined,
} as unknown as Parameters<ReturnType<typeof setupRoom>>[0]);

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
const dialog = (): HTMLDialogElement | null =>
	document.querySelector<HTMLDialogElement>('.room-reference-dialog');
const button = (label: string): HTMLButtonElement | undefined =>
	[...(dialog()?.querySelectorAll('button') ?? [])].find(
		({ textContent }) => textContent === label,
	);
async function open(id: number) {
	element('room-messages').dispatchEvent(new CustomEvent('room-jump', { detail: id }));
	await settled();
	return seen();
}
/** The buttons that can be pressed, and what the window says about an answer. */
function seen() {
	return {
		buttons: [...(dialog()?.querySelectorAll('button') ?? [])]
			.filter((item) => !item.matches(':disabled'))
			.map(({ textContent }) => textContent),
		status: dialog()?.querySelector('.room-question-status')?.textContent,
	};
}

async function measure(): Promise<void> {
	const answered = await open(30);
	const asked = await open(20);
	button('Yes')?.click();
	await settled();
	const decided = seen();
	const again = await open(20);
	await open(40);
	button('Reply')?.click();
	await settled();
	const input = element('room-text') as HTMLTextAreaElement;
	const reply = {
		closed: dialog()?.open === false,
		keyboard: document.activeElement === input,
		label: element('room-reply').querySelector('span')?.textContent,
		room: !element('room').hidden,
	};
	input.value = 'Yes, go on';
	(element('room-form') as HTMLFormElement).requestSubmit();
	await settled();
	// Left open for the picture.
	await open(21);
	document.title = `ROOM_ANSWER ${JSON.stringify({ again, answered, asked, decided, height: innerHeight, reply, sent, width: innerWidth })}`;
}
void measure();
