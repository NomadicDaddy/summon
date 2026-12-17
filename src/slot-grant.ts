import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { readActivity, withActiveSeatWrite } from './agent-activity.ts';
import { withBoardSnapshot } from './board.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { inspectHeadDown } from './head-down-model.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import {
	assertSlotGrantCard,
	assertSlotSteward,
	rankedSlotGrants,
	slotRankReason,
	withSlotGrantQueue,
} from './slot-grant-queue.ts';
import { slugFor } from './store.ts';

export const wyrdSlot = z.enum(['A', 'B', 'C']);
const grantState = z.enum(['pending', 'attempted', 'submitted', 'withdrawn']);
const attemptRecord = z.strictObject({
	id: z.uuid(),
	nonce: z.string().min(1),
	state: grantState.exclude(['withdrawn']),
});
const slotRequest = z.strictObject({
	id: z.uuid(),
	requester: z.string().min(1),
	nonce: z.string().min(1),
	work: z.string().min(1).max(120),
	cardId: z.uuid().optional(),
	headDownId: z.uuid().optional(),
	grant: z
		.strictObject({
			slot: wyrdSlot,
			state: grantState,
			headDownId: z.uuid().optional(),
			rankOverride: z
				.strictObject({
					actor: z.literal('steward'),
					at: z.iso.datetime(),
					reason: slotRankReason,
				})
				.optional(),
		})
		.optional(),
});

export type SlotRequest = z.infer<typeof slotRequest>;
export const slotGrantFile = 'slot-grant.json';
const pathFor = (name: string): string => join(runtimePath(name), slotGrantFile);
const attemptPath = (name: string): string => join(runtimePath(name), 'slot-grant-attempt.json');
const timingPath = (name: string): string => join(runtimePath(name), 'slot-grant-timing.json');
const timingRecord = z.strictObject({
	id: z.uuid(),
	requestedAt: z.number().int().nonnegative(),
	grantedAt: z.number().int().nonnegative().optional(),
});

export async function slotGrantTiming(request: SlotRequest) {
	const raw = await optionalText(timingPath(request.requester));
	const timing = raw === undefined ? undefined : timingRecord.parse(JSON.parse(raw) as unknown);
	return timing?.id === request.id ? timing : undefined;
}

async function readRequest(name: string): Promise<SlotRequest | undefined> {
	const raw = await optionalText(pathFor(name));
	if (!raw) return undefined;
	const request = slotRequest.parse(JSON.parse(raw) as unknown);
	if (request.requester !== name) throw new Error('Slot request owner does not match its file.');
	if (request.grant?.state !== 'pending') return request;
	const attempted = await optionalText(attemptPath(name));
	if (!attempted) return request;
	const marker = attemptRecord.parse(JSON.parse(attempted) as unknown);
	if (marker.id === request.id && marker.nonce === request.nonce)
		request.grant.state = marker.state;
	return request;
}

export async function currentSlotRequest(
	name: string,
	nonce?: string,
): Promise<SlotRequest | undefined> {
	const request = await readRequest(name);
	if (!request || (nonce !== undefined && request.nonce !== nonce)) return undefined;
	return (await readActivity(name))?.nonce === request.nonce ? request : undefined;
}

async function save(request: SlotRequest): Promise<SlotRequest> {
	await atomicWrite(pathFor(request.requester), JSON.stringify(slotRequest.parse(request)));
	try {
		if (!request.grant) {
			await atomicWrite(
				timingPath(request.requester),
				JSON.stringify({ id: request.id, requestedAt: Date.now() }),
			);
		} else if (request.grant.state === 'pending') {
			const timing = await slotGrantTiming(request);
			if (timing) {
				await atomicWrite(
					timingPath(request.requester),
					JSON.stringify({ ...timing, grantedAt: Date.now() }),
				);
			}
		}
	} catch {
		console.error('Slot grant saved. Timing is unavailable for quiet admission.');
	}
	return request;
}

export async function activeSlotHeadDown(name: string): Promise<string | undefined> {
	const state = await inspectHeadDown(name);
	return state?.phase === 'active' ? state.id : undefined;
}

/** A queued request is eligible only while its original head-down request is active. */
async function isCurrentQueuedRequest(request: SlotRequest): Promise<boolean> {
	return (
		(await readActivity(request.requester))?.nonce === request.nonce &&
		request.headDownId !== undefined &&
		request.headDownId === (await activeSlotHeadDown(request.requester))
	);
}

export async function slotGrantQueue() {
	return withSlotGrantQueue(() =>
		withBoardSnapshot(async (board) => {
			await assertSlotSteward();
			return withActiveSeatWrite(() =>
				rankedSlotGrants(board, readRequest, isCurrentQueuedRequest),
			);
		}),
	);
}

export async function requestSlot(work: string, cardId?: string): Promise<SlotRequest> {
	const name = currentAgent();
	const goal = work.trim();
	if (!goal || goal.length > 120 || /\p{Cc}/u.test(goal))
		throw new Error('Slot request work must be one line of 1–120 characters.');
	const request = (headDownId?: string) =>
		withActiveSeatWrite(async () => {
			await assertCommunicationsOpen();
			const prior = await currentSlotRequest(name);
			if (prior?.grant?.state === 'attempted')
				throw new Error(
					'Slot grant input may have begun. Ask Steward to withdraw it first.',
				);
			if (
				prior &&
				prior.work === goal &&
				prior.cardId === cardId &&
				prior.headDownId === headDownId &&
				(!prior.grant || prior.grant.state === 'pending')
			)
				return prior;
			const nonce = process.env.SUMMON_NONCE;
			if (!nonce) throw new Error('A current launch is required.');
			return save({
				id: randomUUID(),
				requester: name,
				nonce,
				work: goal,
				cardId,
				headDownId,
			});
		});
	return withSlotGrantQueue(() =>
		locked(`${pathFor(name)}.lock`, () => {
			if (!cardId) return request();
			return withBoardSnapshot(async (board) => {
				assertSlotGrantCard(board, cardId, name);
				const headDownId = await activeSlotHeadDown(name);
				if (!headDownId)
					throw new Error('A queued slot request requires active head-down.');
				return request(headDownId);
			});
		}),
	);
}

/** Record a decision for one request. This store does not allocate or release slots. */
export async function decideSlotGrant(
	requester: string,
	id: string,
	slot?: z.infer<typeof wyrdSlot>,
	override?: string,
): Promise<SlotRequest> {
	const name = slugFor(requester);
	if (currentAgent() !== 'steward' || name === 'steward')
		throw new Error('Only Steward can record slot grants to another seat.');
	const decide = (rankCheck?: (request: SlotRequest) => Promise<void>) =>
		withActiveSeatWrite(async () => {
			await assertSlotSteward();
			await assertCommunicationsOpen();
			const request = await currentSlotRequest(name);
			if (!request || request.id !== id) throw new Error('No matching current slot request.');
			if (slot !== undefined) {
				if (request.grant) throw new Error('This slot request already has a decision.');
				if (request.cardId) await rankCheck?.(request);
				else if (override !== undefined)
					throw new Error('Only ranked slot requests accept an override.');
				const headDownId = await activeSlotHeadDown(name);
				if (request.cardId && (!headDownId || headDownId !== request.headDownId))
					throw new Error('The requesting head-down is no longer active.');
				if ((await currentSlotRequest(name))?.id !== request.id)
					throw new Error('The requesting launch changed during issue.');
				return save({
					...request,
					grant: {
						slot,
						state: 'pending',
						headDownId,
						rankOverride:
							override === undefined
								? undefined
								: {
										actor: 'steward',
										at: new Date().toISOString(),
										reason: slotRankReason.parse(override),
									},
					},
				});
			}
			if (!request.grant) throw new Error('This slot request has no grant to withdraw.');
			return save({ ...request, grant: { ...request.grant, state: 'withdrawn' } });
		});
	return withSlotGrantQueue(() =>
		locked(`${pathFor(name)}.lock`, async () => {
			const request = await currentSlotRequest(name);
			if (slot === undefined || !request?.cardId) return decide();
			return withBoardSnapshot((board) =>
				decide(async (current) => {
					if (!current.cardId) throw new Error('Expected a ranked slot request.');
					assertSlotGrantCard(board, current.cardId, name);
					const rank = await rankedSlotGrants(board, readRequest, isCurrentQueuedRequest);
					if (override === undefined && (rank.hold || rank.queue[0]?.requestId !== id))
						throw new Error(
							rank.hold ??
								'A higher-ranked slot request is waiting. Read --slot-grant queue.',
						);
					// The lease schema imports wyrdSlot from this module.
					const { slotLeaseStatus } = await import('./slot-lease.ts');
					if (
						(await slotLeaseStatus()).some(
							(lease) => lease.slot === slot && lease.state === 'held',
						)
					)
						throw new Error(`Slot ${slot} is held. Read --slot status.`);
				}),
			);
		}),
	);
}

export async function markSlotGrant(
	request: SlotRequest,
	before: z.infer<typeof attemptRecord>['state'],
	after: z.infer<typeof attemptRecord>['state'],
): Promise<boolean> {
	const name = request.requester;
	return locked(`${pathFor(name)}.lock`, async () => {
		const current = await currentSlotRequest(name, request.nonce);
		if (
			current?.id !== request.id ||
			current.grant?.state !== before ||
			current.grant.slot !== request.grant?.slot
		)
			return false;
		await atomicWrite(
			attemptPath(name),
			JSON.stringify({ id: current.id, nonce: current.nonce, state: after }),
		);
		return true;
	});
}
