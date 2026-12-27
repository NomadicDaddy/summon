import type { LocalEvent } from '../local-room.ts';
import type { PulseParty } from './pulse-types.ts';

import { configuredOperatorIdentity } from '../operator-identity.ts';
import { addressableText } from '../room-address.ts';
import { addressedTo, explicitNames } from '../room-wake.ts';
import { listAgentSlugs } from '../store.ts';

type AddressedEvent = Pick<LocalEvent, 'groups' | 'id' | 'text'>;

/** The names an @ reaches the operator by. The Diary's shorthand is not one of them. */
async function operatorMentions(): Promise<string[]> {
	const { aliases, display, mentionOnly } = await configuredOperatorIdentity();
	return [display, ...aliases, ...mentionOnly];
}

/**
 * Whom each post addresses, by the rule that delivers it. `@all` is the whole team and not the
 * operator. The text is read here, once for each post, and only the names go on to the window.
 */
export function addresseeReader(
	team: () => Promise<string[]> = listAgentSlugs,
	operator: () => Promise<string[]> = operatorMentions,
): (events: readonly AddressedEvent[]) => Promise<ReadonlyMap<number, PulseParty[]>> {
	const known = new Map<number, PulseParty[]>();
	return async (events) => {
		const fresh = events.filter(({ id }) => !known.has(id));
		if (fresh.length === 0) return known;
		const [slugs, names] = await Promise.all([team(), operator()]);
		for (const event of fresh) {
			const parties: PulseParty[] = slugs
				.filter((slug) => addressedTo(event, slug))
				.map((slug) => ({ kind: 'seat', slug }));
			const text = addressableText(event.text);
			if (explicitNames({ ...event, text }, names, false).length > 0)
				parties.push({ kind: 'operator' });
			known.set(event.id, parties);
		}
		const oldest = events[0]?.id ?? 0;
		for (const id of known.keys()) if (id < oldest) known.delete(id);
		return known;
	};
}
