import type { WakeSend } from './wake-part.ts';

import { communicationState } from './communication-state.ts';
import { isHibernated } from './hibernation.ts';
import { ownMailbox } from './mail-identity.ts';
import { NotificationNotSentError } from './notification-delivery.ts';
import { operatorViewing } from './operator-view.ts';
import { restSuppressed } from './rest.ts';
import { currentSlotRequest, markSlotGrant } from './slot-grant.ts';

export async function deliverSlotGrant(
	name: string,
	nonce: string,
	send: WakeSend,
	owns: () => Promise<boolean>,
	providerAllowed?: () => Promise<boolean>,
): Promise<boolean> {
	ownMailbox(name);
	const request = await currentSlotRequest(name, nonce);
	const grant = request?.grant;
	if (!request || grant?.state !== 'pending') return false;

	const open = async (): Promise<boolean> =>
		(await owns()) &&
		!(await communicationState()).paused &&
		!(await isHibernated(name)) &&
		!(await operatorViewing(name)) &&
		!(await restSuppressed(name));
	if (!(await open()) || (providerAllowed && !(await providerAllowed()))) return false;
	if (!(await markSlotGrant(request, 'pending', 'attempted'))) return false;

	const stillCurrent = async (): Promise<boolean> => {
		if (!(await open())) return false;
		const current = await currentSlotRequest(name, nonce);
		return current?.id === request.id && current.grant?.state === 'attempted';
	};
	try {
		if (!(await stillCurrent()))
			throw new NotificationNotSentError('Slot grant is no longer eligible for delivery.');
		await send(
			`Summon work slot ${grant.slot} grant for request ${request.id}. Read summon --slot-grant status and verify the grant is still current before acting.`,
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
