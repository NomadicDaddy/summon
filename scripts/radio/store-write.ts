// The write child for Summon Radio's live steps (live-steps plan r3, section 3). Usage:
//   bun scripts/radio/store-write.ts --run-root <temp> --store <temp>/team-simulated <action json>
// The action is one of { do: 'post', from, text, replyTo }, { do: 'move', card, state } or
// { do: 'read' }. It proves where it is (store-guard.ts) before it imports any Summon writer, writes
// through Summon's own locked Room and Board writers only, walks the store again afterwards, and
// prints one JSON result. Exit 2: refused, nothing written. Exit 1: any other failure.
import { sep } from 'node:path';
import { z } from 'zod';

import { boardStates } from '../../src/board-states.ts';
import { cardTitle, postText, seatName } from './safe-text.ts';
import { GuardError, guardStore, unexpectedChanges, walkStore } from './store-guard.ts';

const action = z.discriminatedUnion('do', [
	z
		.object({
			do: z.literal('post'),
			from: seatName,
			text: postText,
			replyTo: z.number().int().positive().nullable(),
		})
		.strict(),
	z.object({ do: z.literal('move'), card: cardTitle, state: z.enum(boardStates) }).strict(),
	z.object({ do: z.literal('read') }).strict(),
]);
type Action = z.infer<typeof action>;

function argument(args: string[], flag: string): string {
	const index = args.indexOf(flag);
	const value = index >= 0 ? args[index + 1] : undefined;
	if (!value) throw new GuardError(`store-write refused: ${flag} is required.`);
	return value;
}

/** The folder each action may change; anything else changed fails the step. */
const ALLOWED: Record<Action['do'], string | null> = { post: 'room', move: 'board', read: null };

async function perform(request: Action): Promise<unknown> {
	if (request.do === 'post') {
		const { appendLocalEvent } = await import('../../src/local-room.ts');
		const { listAgentSlugs } = await import('../../src/store.ts');
		const slug = request.from.toLowerCase();
		// A registered name never becomes a fixture seat (engine-setup refuses it), so only the
		// store's own seats can post.
		if (slug === 'operator' || !(await listAgentSlugs()).includes(slug))
			throw new GuardError(
				`store-write refused: "${request.from}" is not a seat in the store.`,
			);
		const event = await appendLocalEvent({
			sender: { kind: 'agent', id: slug },
			text: request.text,
			replyTo: request.replyTo,
			source: 'local',
		});
		return { event };
	}
	if (request.do === 'move') {
		const { readBoard, updateBoardItem } = await import('../../src/board.ts');
		const matches = (await readBoard()).items.filter(
			(item) => item.title === request.card && !item.archived,
		);
		const [card] = matches;
		if (!card || matches.length > 1)
			throw new Error(`No single card in the store is titled "${request.card}".`);
		const board = await updateBoardItem(card.id, card.revision, { state: request.state });
		const after = board.items.find((item) => item.id === card.id);
		if (!after) throw new Error('The moved card is missing from the board.');
		return {
			card: {
				id: after.id,
				state: after.state,
				revision: after.revision,
				before: card.revision,
			},
		};
	}
	const { localEvents } = await import('../../src/local-room.ts');
	const { readBoard } = await import('../../src/board.ts');
	return {
		events: await localEvents(),
		cards: (await readBoard()).items.map(({ id, title, state, revision, archived }) => ({
			id,
			title,
			state,
			revision,
			archived,
		})),
	};
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const runRoot = argument(args, '--run-root');
	const store = argument(args, '--store');
	const parsed = action.safeParse(JSON.parse(args.at(-1) ?? 'null') as unknown);
	if (!parsed.success) throw new GuardError('store-write refused: the action is not valid.');
	const request = parsed.data;
	await guardStore({ runRoot, store, move: request.do === 'move', liveSeats: true });
	const { listAgentSlugs } = await import('../../src/store.ts');
	// Live seats drop lock files under their own runtime folders mid-walk (#92513).
	const seats = await listAgentSlugs();
	const before = await walkStore(store, seats);
	const result = await perform(request);
	// Again after the write: a new link, or a change outside the action's own folder, fails.
	const after = await walkStore(store, seats);
	const allowed = ALLOWED[request.do];
	const changed = unexpectedChanges(before, after, allowed, await listAgentSlugs());
	if (changed.length)
		throw new Error(
			`store-write changed paths outside ${allowed ?? 'nothing'}: ${changed.join(', ')}.`,
		);
	const integrations = after.filter((path) => path.startsWith(`integrations${sep}`));
	console.log(JSON.stringify({ ...(result as object), integrations }));
}

try {
	await main();
} catch (error: unknown) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(error instanceof GuardError ? 2 : 1);
}
