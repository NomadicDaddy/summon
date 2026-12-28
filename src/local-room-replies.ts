import type { LocalEvent } from './local-room.ts';

import { cachedLocalEvents } from './local-room.ts';
import { decidedQuestion } from './room-question.ts';
import { isRoomReaction } from './room-reaction-kind.ts';

export interface RoomReply extends Pick<LocalEvent, 'id' | 'sender'> {
	/** The whole reply when it answers a question or takes it back: the question's card shows it. */
	decision?: LocalEvent;
}
export type RoomReplies = Record<number, RoomReply[]>;

/** The Room renders at most 300 parents. Return metadata, and a question's decision, in history order. */
export async function localRoomReplies(
	value: unknown,
	readEvents = cachedLocalEvents,
): Promise<RoomReplies> {
	if (!Array.isArray(value) || value.length > 300)
		throw new Error('Invalid Room reply parent list.');
	const parents = new Set<number>();
	for (const id of value as unknown[]) {
		if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
			throw new Error('Invalid Room reply parent id.');
		parents.add(id);
	}
	const replies: RoomReplies = {};
	if (parents.size === 0) return replies;
	for (const event of await readEvents()) {
		if (event.replyTo === null || !parents.has(event.replyTo) || isRoomReaction(event))
			continue;
		(replies[event.replyTo] ??= []).push({
			id: event.id,
			sender: event.sender,
			...(decidedQuestion(event) === undefined ? {} : { decision: event }),
		});
	}
	return replies;
}
