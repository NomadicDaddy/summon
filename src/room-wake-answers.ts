import {
	directlyNamed,
	operatorPost,
	roomWakeCauses,
	roomWorkAddresses,
	type WakeEvent,
} from './room-wake.ts';
import { loadAgent } from './store.ts';

/** The PM follows the operator's decisions. A registration that can't be read counts as one. */
async function followsDecisions(name: string): Promise<boolean> {
	try {
		return (await loadAgent(name))?.memberType === 'pm';
	} catch {
		return true;
	}
}

/**
 * The events that wake this member. The operator's reply to a teammate's post is for the one it
 * answers, whoever it names (with or without @) and the PM (Phillip #124882); the others read it
 * with their next post. A reply to anything else, such as the operator's own post, wakes everybody.
 */
export async function roomWakesFor<T extends WakeEvent>(
	name: string,
	events: readonly T[],
	ownIds: Pick<ReadonlySet<number>, 'has'>,
	teammatePosts: Pick<ReadonlySet<number>, 'has'>,
): Promise<T[]> {
	const forSomeoneElse = (event: T): boolean =>
		operatorPost(event) &&
		event.replyTo !== null &&
		teammatePosts.has(event.replyTo) &&
		!roomWorkAddresses(event, name, ownIds) &&
		!directlyNamed(event.text, name);
	const causes = roomWakeCauses(name, events, ownIds);
	const own = causes.filter((event) => !forSomeoneElse(event));
	if (own.length === causes.length || (await followsDecisions(name))) return causes;
	return own;
}
