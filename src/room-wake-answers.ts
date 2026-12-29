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

interface RoomWakes<T> {
	/** The events that wake this member. */
	causes: T[];
	/** Nothing unread but replies for someone else, which wake no routine recipient either. */
	onlyForOthers: boolean;
}

/**
 * What in these unread events wakes this member. The operator's reply to a teammate's post is for
 * the one it answers, whoever it names (with or without @) and the PM (Phillip #124882); the others
 * read it with their next post. A reply to anything else, such as the operator's own post, wakes
 * everybody.
 */
export async function roomWakesFor<T extends WakeEvent>(
	name: string,
	events: readonly T[],
	ownIds: Pick<ReadonlySet<number>, 'has'>,
	teammatePosts: Pick<ReadonlySet<number>, 'has'>,
): Promise<RoomWakes<T>> {
	const forSomeoneElse = (event: T): boolean =>
		operatorPost(event) &&
		event.replyTo !== null &&
		teammatePosts.has(event.replyTo) &&
		!roomWorkAddresses(event, name, ownIds) &&
		!directlyNamed(event.text, name);
	const causes = roomWakeCauses(name, events, ownIds);
	const own = causes.filter((event) => !forSomeoneElse(event));
	if (own.length === causes.length || (await followsDecisions(name)))
		return { causes, onlyForOthers: false };
	return { causes: own, onlyForOthers: events.every(forSomeoneElse) };
}
