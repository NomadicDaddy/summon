import { z } from 'zod';

import { settledSupervisionSchema, supervisionSchema } from './slot-exit-proof.ts';
import { wyrdSlot } from './slot-grant.ts';

/** What runtime/slot-leases.json holds: each slot's active lease and its settled runs. */
export const runId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const gitPin = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i);
export const evidenceText = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.regex(/^[^\p{Cc}]+$/u);
export const owner = z.strictObject({ seat: z.string().min(1), nonce: z.string().min(1) });
export const leaseSchema = z.strictObject({
	id: z.uuid(),
	owner,
	run: runId,
	source: gitPin,
	acquiredAt: z.iso.datetime(),
	supervision: supervisionSchema.optional(),
});
const settlementSchema = z.strictObject({
	lease: leaseSchema.extend({ supervision: settledSupervisionSchema.optional() }),
	actor: z.discriminatedUnion('kind', [
		z.strictObject({ kind: z.literal('seat'), ...owner.shape }),
		z.strictObject({ kind: z.literal('operator') }),
		/** Summon saw for itself that the run has ended; see slot-free.ts. */
		z.strictObject({ kind: z.literal('summon') }),
	]),
	evidence: evidenceText,
	settledAt: z.iso.datetime(),
});
export const slotSchema = z.strictObject({
	active: leaseSchema.optional(),
	settlements: z.array(settlementSchema),
});
export const stateSchema = z.strictObject({
	version: z.literal(1),
	slots: z.partialRecord(wyrdSlot, slotSchema),
});

export type Slot = z.infer<typeof wyrdSlot>;
export type LeaseState = z.infer<typeof stateSchema>;
export type Settlement = z.infer<typeof settlementSchema>;
