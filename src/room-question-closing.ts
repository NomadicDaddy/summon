import type { LocalEvent } from './local-room.ts';
import type { RoomClosing } from './room-question.ts';

import { communicationSend } from './communication-gate.ts';
import { readHeadDown } from './head-down-model.ts';
import { localAgent } from './local-room-access.ts';
import { appendLocalCommunication, appendLocalEvent, localEvents } from './local-room.ts';
import { messageBodyArgs } from './message-body-file.ts';
import { roomCursor } from './room-cursor.ts';
import { loadAgent } from './store.ts';

const usage =
	'Usage: summon --room withdraw|settled <question-id> <why> [--replaced-by <post-id>] (or --body-file <path> for the why)';

/** The question's author, the PM and the operator may take a question back. */
async function closingSender(question: LocalEvent): Promise<LocalEvent['sender']> {
	if (!process.env.SUMMON_AGENT) return { kind: 'user', id: 'operator' };
	const name = await localAgent();
	if (question.sender.id !== name && (await loadAgent(name))?.memberType !== 'pm')
		throw new Error(
			`Question #${question.id} is from ${question.sender.id}. Only its author, the PM and the operator can take it back.`,
		);
	return { kind: 'agent', id: name };
}

/** Withdraw a question, or say that it was settled elsewhere; the post's text is the reason. */
export async function closeRoomQuestion(args: string[]): Promise<LocalEvent> {
	const rest = [...args];
	const option = rest.indexOf('--replaced-by');
	const [, replacement] = option === -1 ? [] : rest.splice(option, 2);
	if (option !== -1 && replacement === undefined) throw new Error(usage);
	const [command, value, text, ...extra] = await messageBodyArgs(rest, 2);
	if (value === undefined || !text?.trim() || extra.length > 0) throw new Error(usage);
	const questionId = roomCursor(value);
	const question = (await localEvents()).find((event) => event.id === questionId);
	if (!question?.question) throw new Error(`Post #${questionId} is not a question.`);
	const sender = await closingSender(question);
	const request = await readHeadDown(question.sender.id);
	if (request?.questionId === questionId && request.phase === 'requested')
		throw new Error(
			`Question #${questionId} belongs to a head-down request. End that instead: summon --head-down end ${question.sender.id} ${request.id} <reason>`,
		);
	const closing: RoomClosing = {
		questionId,
		kind: command === 'settled' ? 'settled' : 'withdrawn',
		...(replacement === undefined ? {} : { replacedBy: roomCursor(replacement) }),
	};
	const post = { sender, text, replyTo: questionId, source: 'local', closing };
	return sender.kind === 'user'
		? appendLocalEvent(post)
		: communicationSend('withdraw the Room question', () => appendLocalCommunication(post));
}
