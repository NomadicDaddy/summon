import { join } from 'node:path';
import { z } from 'zod';

import type { LeaseState, Slot } from './slot-lease-model.ts';

import { withActiveSeatWrite } from './agent-activity.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { assertSlotSteward } from './slot-grant-queue.ts';
import { wyrdSlot } from './slot-grant.ts';
import { readSlotLeases } from './slot-lease.ts';
import { loadAgent, slugFor, storageRoot } from './store.ts';

/** An order nobody has renewed for this long no longer says who is next (Steward #123990). */
export const SLOT_ORDER_MS = 6 * 60 * 60_000;

const orderSchema = z.strictObject({
	at: z.iso.datetime(),
	seats: z.array(z.string().min(1)).max(20),
});
const storeSchema = z.partialRecord(wyrdSlot, orderSchema);

/** Who takes a slot next. */
export interface SlotTurn {
	slot: Slot;
	slug: string;
	/** When Steward wrote the order. */
	at: number;
}

export const slotNextPath = (): string => join(storageRoot(), 'runtime', 'slot-next.json');

async function readOrders(): Promise<z.infer<typeof storeSchema>> {
	const raw = await optionalText(slotNextPath());
	return raw === undefined ? {} : storeSchema.parse(JSON.parse(raw));
}

/** Steward's word on whose turn comes after the present run. It grants nothing and notifies nobody. No names clear it. */
export async function setSlotNext(value: string, names: readonly string[]) {
	const slot = wyrdSlot.parse(value);
	const seats = names.map(slugFor);
	return locked(`${slotNextPath()}.lock`, () =>
		withActiveSeatWrite(async () => {
			await assertSlotSteward();
			await assertCommunicationsOpen();
			for (const seat of seats)
				if (!(await loadAgent(seat))) throw new Error(`No teammate named ${seat}.`);
			const orders = storeSchema.parse({
				...(await readOrders()),
				[slot]: { at: new Date().toISOString(), seats },
			});
			await atomicWrite(slotNextPath(), JSON.stringify(orders));
			return orders;
		}),
	);
}

/** The seats still to come: each run taken since the order was written uses up one turn. */
function waiting(order: z.infer<typeof orderSchema>, slot: LeaseState['slots'][Slot]): string[] {
	const seats = [...order.seats];
	const runs = [...(slot?.settlements ?? []).map(({ lease }) => lease), slot?.active];
	for (const run of runs) {
		if (!run || run.acquiredAt <= order.at) continue;
		const turn = seats.indexOf(run.owner.seat);
		if (turn >= 0) seats.splice(turn, 1);
	}
	return seats;
}

/** The first teammate still waiting for each slot, orders of any age. */
export async function slotTurns(): Promise<SlotTurn[]> {
	const [orders, leases] = await Promise.all([readOrders(), readSlotLeases()]);
	return wyrdSlot.options.flatMap((slot) => {
		const order = orders[slot];
		const [slug] = order ? waiting(order, leases.slots[slot]) : [];
		return order && slug !== undefined ? [{ slot, slug, at: Date.parse(order.at) }] : [];
	});
}
