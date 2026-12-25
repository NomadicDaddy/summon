import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { withActiveSeatWrite } from './agent-activity.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent, operatorOnly } from './mail-identity.ts';
import {
	exitProofProblem,
	exitProofSchema,
	identityKey,
	processIdentity,
	settledSupervision,
	settledSupervisionSchema,
	supervisionSchema,
} from './slot-exit-proof.ts';
import { wyrdSlot } from './slot-grant.ts';
import { storageRoot } from './storage-root.ts';

const runId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const gitPin = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i);
const evidenceText = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.regex(/^[^\p{Cc}]+$/u);
const owner = z.strictObject({ seat: z.string().min(1), nonce: z.string().min(1) });
const leaseSchema = z.strictObject({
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
	]),
	evidence: evidenceText,
	settledAt: z.iso.datetime(),
});
const slotSchema = z.strictObject({
	active: leaseSchema.optional(),
	settlements: z.array(settlementSchema),
});
const stateSchema = z.strictObject({
	version: z.literal(1),
	slots: z.partialRecord(wyrdSlot, slotSchema),
});

type Slot = z.infer<typeof wyrdSlot>;
type LeaseState = z.infer<typeof stateSchema>;
type Settlement = z.infer<typeof settlementSchema>;

export const leasePath = (): string => join(storageRoot(), 'runtime', 'slot-leases.json');

/** Call after taking any required seat activity lock. */
export function withSlotLeaseLock<T>(work: () => Promise<T>): Promise<T> {
	return locked(`${leasePath()}.lock`, work);
}

async function readState(path: string): Promise<LeaseState> {
	const raw = await optionalText(path);
	return raw === undefined ? { version: 1, slots: {} } : stateSchema.parse(JSON.parse(raw));
}

function seatOwner(): z.infer<typeof owner> {
	return owner.parse({ seat: currentAgent(), nonce: process.env.SUMMON_NONCE });
}

function settledLease(lease: z.infer<typeof leaseSchema>): Settlement['lease'] {
	const { supervision, ...kept } = lease;
	return { ...kept, ...(supervision && { supervision: settledSupervision(supervision) }) };
}

function sameOwner(a: z.infer<typeof owner>, b: z.infer<typeof owner>): boolean {
	return a.seat === b.seat && a.nonce === b.nonce;
}

export async function acquireSlotLease(slot: Slot, run: string, source: string) {
	const caller = seatOwner();
	const requested = {
		owner: caller,
		run: runId.parse(run),
		source: gitPin.parse(source).toLowerCase(),
	};
	const path = leasePath();
	return withActiveSeatWrite(() =>
		withSlotLeaseLock(async () => {
			const state = await readState(path);
			const record = state.slots[slot];
			const active = record?.active;
			if (active) {
				if (
					sameOwner(active.owner, caller) &&
					active.run === requested.run &&
					active.source === requested.source
				)
					return active;
				throw new Error(
					`Slot ${slot} is held by ${active.owner.seat}; exit is unverified.`,
				);
			}
			if (
				record?.settlements.some(
					({ lease }) => sameOwner(lease.owner, caller) && lease.run === requested.run,
				)
			)
				throw new Error(`Run ${requested.run} already settled on slot ${slot}.`);
			const lease = { id: randomUUID(), ...requested, acquiredAt: new Date().toISOString() };
			state.slots[slot] = { active: lease, settlements: record?.settlements ?? [] };
			await atomicWrite(path, JSON.stringify(state));
			return lease;
		}),
	);
}

/** A release records the caller's positive evidence for the exact run, not an inference from a PID. */
export async function settleSlotLease(slot: Slot, id: string, evidence: string, override: boolean) {
	const actor: Settlement['actor'] = override
		? { kind: 'operator' }
		: { kind: 'seat', ...seatOwner() };
	if (override) operatorOnly();
	const leaseId = z.uuid().parse(id);
	const detail = evidenceText.parse(evidence);
	const path = leasePath();
	return withActiveSeatWrite(() =>
		withSlotLeaseLock(async () => {
			const state = await readState(path);
			const record = state.slots[slot];
			const previous = record?.settlements.find(({ lease }) => lease.id === leaseId);
			const active = record?.active;
			if (
				previous?.lease.id === leaseId &&
				previous.evidence === detail &&
				((actor.kind === 'operator' && previous.actor.kind === 'operator') ||
					(actor.kind === 'seat' &&
						previous.actor.kind === 'seat' &&
						sameOwner(actor, previous.actor)))
			)
				return previous;
			if (!active || active.id !== leaseId)
				throw new Error(`Slot ${slot} has no matching lease.`);
			if (actor.kind === 'seat' && !sameOwner(active.owner, actor)) {
				throw new Error('Only the owning launch may release a slot lease.');
			}
			if (actor.kind === 'seat' && active.supervision && !active.supervision.startupAbort)
				throw new Error(
					'The supervisor must verify exit, or the operator must settle the lease.',
				);
			const settlement = {
				lease: settledLease(active),
				actor,
				evidence: detail,
				settledAt: new Date().toISOString(),
			};
			state.slots[slot] = { settlements: [...record.settlements, settlement] };
			await atomicWrite(path, JSON.stringify(state));
			return settlement;
		}),
	);
}

/** Hold the active-seat and lease locks through each durable supervision transition. */
async function updateSupervisedLease<T>(
	slot: Slot,
	id: string,
	update: (active: z.infer<typeof leaseSchema>, record: z.infer<typeof slotSchema>) => T,
	afterWrite?: () => Promise<void>,
): Promise<T> {
	const caller = seatOwner();
	const leaseId = z.uuid().parse(id);
	const path = leasePath();
	return withActiveSeatWrite(() =>
		withSlotLeaseLock(async () => {
			const state = await readState(path);
			const record = state.slots[slot];
			const active = record?.active;
			if (!active || active.id !== leaseId)
				throw new Error(`Slot ${slot} has no matching lease.`);
			if (!sameOwner(active.owner, caller))
				throw new Error('Only the owning launch may supervise the lease.');
			const result = update(active, record);
			await atomicWrite(path, JSON.stringify(state));
			await afterWrite?.();
			return result;
		}),
	);
}

export function reserveSlotSupervisor(slot: Slot, id: string): Promise<string> {
	return updateSupervisedLease(slot, id, (active) => {
		if (active.supervision) throw new Error('This lease already has a supervisor attempt.');
		const attemptId = randomUUID();
		active.supervision = { attemptId, reservedAt: new Date().toISOString() };
		return attemptId;
	});
}

export function recordSlotStartupAbort(slot: Slot, id: string, attemptId: string, reason: string) {
	return updateSupervisedLease(slot, id, (active) => {
		const attempt = active.supervision;
		if (!attempt || attempt.attemptId !== attemptId || attempt.root || attempt.startupAbort)
			throw new Error('No matching unstarted slot supervisor attempt.');
		attempt.startupAbort = { at: new Date().toISOString(), reason: evidenceText.parse(reason) };
	});
}

export function recordSlotSupervisorMembers(
	slot: Slot,
	id: string,
	attemptId: string,
	value: unknown,
) {
	const members = z.array(processIdentity).parse(value);
	return updateSupervisedLease(slot, id, (active) => {
		const attempt = active.supervision;
		if (!attempt?.root || attempt.attemptId !== attemptId || attempt.proof)
			throw new Error('No matching running slot supervisor attempt.');
		const known = new Map(
			attempt.observed?.map((identity) => [identityKey(identity), identity]),
		);
		for (const member of members) known.set(identityKey(member), member);
		attempt.observed = [...known.values()];
	});
}

export function recordSlotSupervisorRoot(
	slot: Slot,
	id: string,
	attemptId: string,
	supervisorPid: number,
	value: unknown,
	resume: () => Promise<void>,
) {
	const root = processIdentity.parse(value);
	return updateSupervisedLease(
		slot,
		id,
		(active) => {
			const attempt = active.supervision;
			if (!attempt || attempt.attemptId !== attemptId || attempt.root || attempt.startupAbort)
				throw new Error('No matching unstarted slot supervisor attempt.');
			attempt.supervisorPid = supervisorPid;
			attempt.root = root;
		},
		resume,
	);
}

export function completeSlotSupervisor(slot: Slot, id: string, attemptId: string, value: unknown) {
	const proof = exitProofSchema.parse(value);
	return updateSupervisedLease(slot, id, (active, record) => {
		const attempt = active.supervision;
		if (!attempt?.root || attempt.attemptId !== attemptId || attempt.proof)
			throw new Error('No matching unfinished slot supervisor attempt.');
		attempt.proof = proof;
		const problem = exitProofProblem(attempt.root, attempt.observed ?? [], proof);
		if (problem) return { problem };
		const settlement: Settlement = {
			lease: settledLease(active),
			actor: { kind: 'seat', ...active.owner },
			evidence: `Windows job supervisor ${attemptId} reported zero active processes and identified ${proof.exited.length} of ${proof.lifetimeCount} process exits.`,
			settledAt: new Date().toISOString(),
		};
		record.settlements.push(settlement);
		delete record.active;
		return { settlement, exitCode: proof.rootExitCode };
	});
}

export async function slotLeaseStatus() {
	const { slots } = await readState(leasePath());
	return wyrdSlot.options.map((slot) => {
		const record = slots[slot];
		return {
			slot,
			state: record?.active ? 'held' : 'free',
			...(record?.active && {
				lease: record.active,
				exit: 'unverified',
				ageMs: Math.max(0, Date.now() - Date.parse(record.active.acquiredAt)),
			}),
			lastSettlement: record?.settlements.at(-1),
		};
	});
}

export async function slotLeaseSettled(
	slot: z.infer<typeof wyrdSlot>,
	id: string,
): Promise<boolean> {
	const { slots } = await readState(leasePath());
	return slots[slot]?.settlements.some(({ lease }) => lease.id === id) ?? false;
}
