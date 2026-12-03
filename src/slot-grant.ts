import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { readActivity, withActiveSeatWrite } from './agent-activity.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { loadAgent, slugFor } from './store.ts';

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
	grant: z
		.strictObject({
			slot: wyrdSlot,
			state: grantState,
		})
		.optional(),
});

export type SlotRequest = z.infer<typeof slotRequest>;
export const slotGrantFile = 'slot-grant.json';
const pathFor = (name: string): string => join(runtimePath(name), slotGrantFile);
const attemptPath = (name: string): string => join(runtimePath(name), 'slot-grant-attempt.json');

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
	return request;
}

export async function requestSlot(work: string): Promise<SlotRequest> {
	const name = currentAgent();
	const goal = work.trim();
	if (!goal || goal.length > 120 || /\p{Cc}/u.test(goal))
		throw new Error('Slot request work must be one line of 1–120 characters.');
	return locked(`${pathFor(name)}.lock`, () =>
		withActiveSeatWrite(async () => {
			await assertCommunicationsOpen();
			const prior = await currentSlotRequest(name);
			if (prior?.grant?.state === 'attempted')
				throw new Error(
					'Slot grant input may have begun. Ask Steward to withdraw it first.',
				);
			if (prior && prior.work === goal && (!prior.grant || prior.grant.state === 'pending'))
				return prior;
			const nonce = process.env.SUMMON_NONCE;
			if (!nonce) throw new Error('A current launch is required.');
			return save({ id: randomUUID(), requester: name, nonce, work: goal });
		}),
	);
}

/** Record a decision for one request. This store does not allocate or release slots. */
export async function decideSlotGrant(
	requester: string,
	id: string,
	slot?: z.infer<typeof wyrdSlot>,
): Promise<SlotRequest> {
	const actor = currentAgent();
	const name = slugFor(requester);
	if (actor !== 'steward' || actor === name)
		throw new Error('Only Steward can record slot grants to another seat.');
	return locked(`${pathFor(name)}.lock`, () =>
		withActiveSeatWrite(async () => {
			const steward = await loadAgent(actor);
			if (steward?.memberType !== 'pm' || slugFor(steward.name) !== actor)
				throw new Error('Slot grants require the registered Steward seat.');
			await assertCommunicationsOpen();
			const request = await currentSlotRequest(name);
			if (!request || request.id !== id) throw new Error('No matching current slot request.');
			if (slot !== undefined) {
				if (request.grant) throw new Error('This slot request already has a decision.');
				return save({ ...request, grant: { slot, state: 'pending' } });
			}
			if (!request.grant) throw new Error('This slot request has no grant to withdraw.');
			return save({ ...request, grant: { ...request.grant, state: 'withdrawn' } });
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
