import {
	directlyNamed,
	operatorPost,
	roomWakeCauses,
	roomWorkAddresses,
	type WakeEvent,
} from './room-wake.ts';
import { loadAgent } from './store.ts';

/** The PM follows the operator's decisions. A missing or unreadable registration counts as one. */
async function followsDecisions(name: string): Promise<boolean> {
	try {
		const record = await loadAgent(name);
		return !record || record.memberType === 'pm';
	} catch {
		return true;
	}
}

type PostIds = Pick<ReadonlySet<number>, 'has'>;

/**
 * Which of these events are the operator's replies for someone else. A reply to a teammate's post is
 * for the one it answers, whoever it names (with or without @) and the PM (Phillip #124882); the
 * others read it with their next post. A reply to anything else, such as the operator's own post,
 * is for everybody.
 */
export async function repliesForOthers<T extends WakeEvent>(
	name: string,
	events: readonly T[],
	ownIds: PostIds,
	teammatePosts: PostIds,
): Promise<ReadonlySet<T>> {
	const replies = events.filter(
		(event) =>
			operatorPost(event) &&
			event.replyTo !== null &&
			teammatePosts.has(event.replyTo) &&
			!roomWorkAddresses(event, name, ownIds) &&
			!directlyNamed(event.text, name),
	);
	return new Set(replies.length && !(await followsDecisions(name)) ? replies : []);
}

interface RoomWakes<T> {
	/** The events that wake this member. */
	causes: T[];
	/** Nothing unread but replies for someone else, which wake no routine recipient either. */
	onlyForOthers: boolean;
}

/** What in these unread events wakes this member. */
export async function roomWakesFor<T extends WakeEvent>(
	name: string,
	events: readonly T[],
	ownIds: PostIds,
	teammatePosts: PostIds,
): Promise<RoomWakes<T>> {
	const others = await repliesForOthers(name, events, ownIds, teammatePosts);
	return {
		causes: roomWakeCauses(name, events, ownIds).filter((event) => !others.has(event)),
		onlyForOthers: others.size === events.length,
	};
}
