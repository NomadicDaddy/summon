import type { LocalEvent } from './local-room.ts';

export const ROOM_CHOICE_MAX_LENGTH = 120;

export interface RoomQuestion {
	kind: 'approval' | 'question';
	choices: string[];
	allowFreeform: boolean;
}
export interface RoomAnswer {
	questionId: number;
	choice: number | null;
}
/** Takes a question back. The post that carries it is a reply to the question, and says why. */
export interface RoomClosing {
	questionId: number;
	kind: 'withdrawn' | 'settled';
	/** The post that stands in for the question now. */
	replacedBy?: number;
}

/** The question an event answers or takes back. */
export const decidedQuestion = (
	event: Pick<Partial<LocalEvent>, 'answer' | 'closing'> | null | undefined,
): number | undefined => event?.answer?.questionId ?? event?.closing?.questionId;

/** What a reader of a question needs to see when it has been taken back. */
export interface ClosedQuestion {
	kind: RoomClosing['kind'];
	by: string;
	at: string;
	post: number;
	replacedBy?: number;
}

/** The questions taken back in these events, by the question's id. */
export function closedQuestions(events: readonly LocalEvent[]): Map<number, ClosedQuestion> {
	const closed = new Map<number, ClosedQuestion>();
	for (const { at, closing, id, sender } of events) {
		if (!closing) continue;
		const { kind, questionId, replacedBy } = closing;
		closed.set(questionId, {
			kind,
			by: sender.id,
			at,
			post: id,
			...(replacedBy === undefined ? {} : { replacedBy }),
		});
	}
	return closed;
}

/** The event as it is, or a question marked as taken back. */
export function withClosed<T extends { id: number }>(
	event: T,
	closed: ReadonlyMap<number, ClosedQuestion>,
): T & { closed?: ClosedQuestion } {
	const found = closed.get(event.id);
	return found ? { ...event, closed: found } : event;
}

/** The validated human answer addresses the author of the original question. */
export function answerRecipient(
	event: LocalEvent,
	history: readonly LocalEvent[],
): string | undefined {
	if (event.sender.kind !== 'user' || !event.answer) return undefined;
	const request = history.find((item) => item.id === event.answer?.questionId);
	return request?.question && request.sender.kind === 'agent' ? request.sender.id : undefined;
}

function validQuestion(value: unknown): value is RoomQuestion {
	if (!value || typeof value !== 'object') return false;
	const q = value as Partial<RoomQuestion>;
	return (
		(q.kind === 'approval' || q.kind === 'question') &&
		typeof q.allowFreeform === 'boolean' &&
		Array.isArray(q.choices) &&
		q.choices.length <= 8 &&
		(q.choices.length > 0 || q.allowFreeform) &&
		q.choices.every(
			(s: unknown) =>
				typeof s === 'string' &&
				s.trim() === s &&
				s.length > 0 &&
				s.length <= ROOM_CHOICE_MAX_LENGTH,
		) &&
		new Set(q.choices).size === q.choices.length &&
		(q.kind !== 'approval' ||
			(!q.allowFreeform && JSON.stringify(q.choices) === '["Yes","No"]'))
	);
}

function validClosing(event: Partial<LocalEvent>, previous: readonly LocalEvent[]): boolean {
	const closing = event.closing as Partial<RoomClosing> | null | undefined;
	if (!closing || typeof closing !== 'object') return false;
	const { kind, questionId, replacedBy } = closing;
	return (
		(kind === 'withdrawn' || kind === 'settled') &&
		(event.sender?.kind === 'agent' || event.sender?.kind === 'user') &&
		event.question === undefined &&
		event.answer === undefined &&
		Number.isSafeInteger(questionId) &&
		questionId === event.replyTo &&
		Boolean(event.text?.trim()) &&
		(replacedBy === undefined ||
			(Number.isSafeInteger(replacedBy) && replacedBy > 0 && replacedBy !== questionId)) &&
		previous.some((item) => item.id === questionId && item.question !== undefined)
	);
}

export function validQuestionEvent(
	event: Partial<LocalEvent>,
	previous: readonly LocalEvent[],
): boolean {
	if (
		event.question !== undefined &&
		(!validQuestion(event.question) ||
			event.sender?.kind !== 'agent' ||
			event.answer !== undefined)
	)
		return false;
	if (event.closing !== undefined) return validClosing(event, previous);
	if (event.answer === undefined) return true;
	const a = event.answer as RoomAnswer | null;
	if (
		!a ||
		typeof a !== 'object' ||
		event.sender?.kind !== 'user' ||
		!Number.isSafeInteger(a.questionId) ||
		a.questionId !== event.replyTo
	)
		return false;
	const q = previous.find((item) => item.id === a.questionId)?.question;
	if (!q) return false;
	if (a.choice === null) return q.allowFreeform && Boolean(event.text?.trim());
	return (
		Number.isSafeInteger(a.choice) &&
		a.choice >= 0 &&
		a.choice < q.choices.length &&
		event.text === q.choices[a.choice]
	);
}
