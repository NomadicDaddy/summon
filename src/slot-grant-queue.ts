import { join } from 'node:path';
import { z } from 'zod';

import type { BoardItem, BoardSnapshot } from './board-model.ts';
import type { SlotRequest } from './slot-grant.ts';

import { withActiveSeatWrite } from './agent-activity.ts';
import { withBoardSnapshot } from './board.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent } from './mail-identity.ts';
import { listAgentSlugs, loadAgent, slugFor, storageRoot } from './store.ts';

export const slotRankReason = z
	.string()
	.trim()
	.min(1)
	.max(250)
	.regex(/^[^\p{Cc}]+$/u);
const orderSchema = z.strictObject({
	boardRevision: z.number().int().nonnegative(),
	entries: z.array(z.strictObject({ cardId: z.uuid(), reason: slotRankReason })).max(1000),
});
const storedOrderSchema = orderSchema.extend({
	entries: z
		.array(orderSchema.shape.entries.element.extend({ owner: z.string().min(1) }))
		.max(1000),
});
const orderPath = (): string => join(storageRoot(), 'runtime', 'slot-grant-order.json');
type RequestReader = (seat: string) => Promise<SlotRequest | undefined>;

export function withSlotGrantQueue<T>(action: () => Promise<T>): Promise<T> {
	return locked(`${orderPath()}.lock`, action);
}

export async function assertSlotSteward(): Promise<void> {
	const actor = currentAgent();
	const steward = actor === 'steward' ? await loadAgent(actor) : undefined;
	if (steward?.memberType !== 'pm' || slugFor(steward.name) !== actor)
		throw new Error('Slot grants require the registered Steward seat.');
}

function eligible(card: BoardItem | undefined): card is BoardItem {
	return !!card && !card.archived && (card.state === 'doing' || card.state === 'ready');
}

export async function setSlotGrantOrder(value: unknown) {
	const order = orderSchema.parse(value);
	return withSlotGrantQueue(() =>
		withBoardSnapshot((board) =>
			withActiveSeatWrite(async () => {
				await assertSlotSteward();
				await assertCommunicationsOpen();
				if (board.revision !== order.boardRevision)
					throw new Error(
						`Board changed to revision ${board.revision}. Refresh with --slot-grant queue.`,
					);
				const cardIds = order.entries.map(({ cardId }) => cardId);
				if (new Set(cardIds).size !== cardIds.length)
					throw new Error('Rank each card only once.');
				const cards = new Map(board.items.map((card) => [card.id, card]));
				const entries = order.entries.map((entry) => {
					const card = cards.get(entry.cardId);
					if (!eligible(card) || !card.owner)
						throw new Error(`Board card ${entry.cardId} is no longer eligible.`);
					return { ...entry, owner: card.owner };
				});
				const stored = { ...order, entries };
				await atomicWrite(orderPath(), JSON.stringify(stored));
				return stored;
			}),
		),
	);
}

export function assertSlotGrantCard(board: BoardSnapshot, cardId: string, requester: string) {
	const card = board.items.find(({ id }) => id === cardId);
	if (!eligible(card) || card.owner !== requester)
		throw new Error(
			'A queued slot request requires an active Board card owned by the requester.',
		);
}

export async function rankedSlotGrants(
	board: BoardSnapshot,
	readRequest: RequestReader,
	isCurrent: (request: SlotRequest) => Promise<boolean>,
) {
	const raw = await optionalText(orderPath());
	const order =
		raw === undefined ? undefined : storedOrderSchema.parse(JSON.parse(raw) as unknown);
	const ranked = new Map(
		order?.entries.map((entry, index) => [entry.cardId, { ...entry, rank: index + 1 }]),
	);
	const cards = new Map(board.items.map((card) => [card.id, card]));
	const queue = [];
	const excluded = [];
	const unranked = [];
	for (const seat of await listAgentSlugs()) {
		const request = await readRequest(seat);
		if (!request?.cardId || request.grant) continue;
		const row = {
			requester: seat,
			requestId: request.id,
			cardId: request.cardId,
			work: request.work,
		};
		const card = cards.get(request.cardId);
		const entry = ranked.get(request.cardId);
		if (!eligible(card)) excluded.push({ ...row, reason: 'Board card is no longer active.' });
		else if (card.owner !== seat)
			excluded.push({ ...row, reason: 'Board card changed owner.' });
		else if (!(await isCurrent(request)))
			excluded.push({ ...row, reason: 'Launch or head-down changed.' });
		else if (entry?.owner === seat) queue.push({ ...row, ...entry });
		else unranked.push(row);
	}
	queue.sort((a, b) => a.rank - b.rank);
	return {
		boardRevision: board.revision,
		rankedAtRevision: order?.boardRevision,
		order: order?.entries ?? [],
		hold: !order
			? 'Steward has not published the queue order.'
			: unranked.length > 0
				? 'An eligible request is unranked. Refresh the queue order.'
				: undefined,
		queue,
		excluded,
		unranked,
	};
}
