import type { WakeSend } from './wake-part.ts';

import { communicationState } from './communication-state.ts';
import { isHibernated } from './hibernation.ts';
import { ownMailbox } from './mail-identity.ts';
import { NotificationNotSentError } from './notification-delivery.ts';
import { operatorViewing } from './operator-view.ts';
import { restSuppressed } from './rest.ts';
import { activeSlotHeadDown, currentSlotRequest, markSlotGrant } from './slot-grant.ts';
import { recoverWakeError, retainWakeError } from './wake-errors.ts';

class SlotGrantInventoryError extends NotificationNotSentError {}

/** Keep a grant failure out of the ordinary receiver cycle and retain its own diagnostic. */
export async function processSlotGrant(
	...args: Parameters<typeof deliverSlotGrant>
): Promise<boolean> {
	const [name] = args;
	let submitted: boolean;
	try {
		submitted = await deliverSlotGrant(...args);
	} catch (error: unknown) {
		const stage =
			error instanceof SlotGrantInventoryError
				? 'slot grant inventory'
				: 'slot grant delivery';
		try {
			const { changed } = await retainWakeError(name, stage, error);
			if (changed) console.error(`${name}: ${stage} failed; inspect own mail status.`);
		} catch {
			console.error(`${name}: could not retain the ${stage} diagnostic.`);
		}
		return false;
	}
	await recoverWakeError(name, 'slot grant inventory').catch(() => {
		console.error(`${name}: could not mark slot grant inventory recovered.`);
	});
	return submitted;
}

export async function deliverSlotGrant(
	name: string,
	nonce: string,
	send: WakeSend,
	owns: () => Promise<boolean>,
	providerAllowed?: () => Promise<boolean>,
): Promise<boolean> {
	ownMailbox(name);
	const request = await currentSlotRequest(name, nonce).catch((error: unknown) => {
		throw new SlotGrantInventoryError('Slot grant inventory could not be read.', {
			cause: error,
		});
	});
	const grant = request?.grant;
	if (!request || grant?.state !== 'pending') return false;

	const open = async (): Promise<boolean> =>
		(await owns()) &&
		!(await communicationState()).paused &&
		!(await isHibernated(name)) &&
		!(await operatorViewing(name)) &&
		!(await restSuppressed(name));
	const matchingHeadDown = async (): Promise<boolean> =>
		(await activeSlotHeadDown(name)) === grant.headDownId;
	if (!(await open()) || (providerAllowed && !(await providerAllowed()))) return false;
	if (!(await matchingHeadDown())) return false;
	if (!(await markSlotGrant(request, 'pending', 'attempted'))) return false;

	const stillCurrent = async (): Promise<boolean> => {
		if (!(await open())) return false;
		const current = await currentSlotRequest(name, nonce);
		return (
			current?.id === request.id &&
			current.grant?.state === 'attempted' &&
			current.grant.slot === grant.slot &&
			current.grant.headDownId === grant.headDownId &&
			(await matchingHeadDown())
		);
	};
	try {
		if (!(await stillCurrent()))
			throw new NotificationNotSentError('Slot grant is no longer eligible for delivery.');
		const instruction = request.cardId
			? ` Verify the current grant with summon --slot-grant status, then acquire exact slot ${grant.slot} for your run and pin with summon --slot acquire before START or heavy work. If acquire refuses, stay stopped and report to Steward.`
			: ' Read summon --slot-grant status and verify the grant is still current before acting.';
		await send(
			`Summon work slot ${grant.slot} grant for request ${request.id}.${instruction}`,
			async () => (!providerAllowed || (await providerAllowed())) && (await stillCurrent()),
			stillCurrent,
		);
	} catch (error: unknown) {
		// Once input may have begun, the attempt stays durable and is never replayed.
		if (error instanceof NotificationNotSentError) {
			await markSlotGrant(request, 'attempted', 'pending');
			return false;
		}
		throw error;
	}
	await markSlotGrant(request, 'attempted', 'submitted');
	return true;
}
