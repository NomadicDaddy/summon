import type { RestScanCache } from './rest.ts';

import { automaticInterruptionReason } from './automatic-interruptions.ts';
import { communicationState } from './communication-state.ts';
import { isHibernated } from './hibernation.ts';
import { assertNotificationOpen, NotificationNotSentError } from './notification-delivery.ts';
import { restSuppressed } from './rest.ts';

/** All automatic transports retain their work while these operator/session gates are closed. */
export async function automaticNoticeSuppressed(
	name: string,
	cache?: RestScanCache,
): Promise<boolean> {
	return (await automaticNoticeSuppression(name, cache)) !== undefined;
}

export async function automaticNoticeSuppression(name: string, cache?: RestScanCache) {
	const pause = await automaticNoticePause(name);
	if (pause) return pause;
	if (await restSuppressed(name, cache)) return 'rest';
	return undefined;
}

export async function automaticNoticePause(name: string) {
	if ((await communicationState()).paused) return 'communications halted';
	if (await isHibernated(name)) return 'hibernated';
	return automaticInterruptionReason(name);
}

/** Recheck immediately before input; a blocked ordinary wake is definitely unsent. */
export async function assertAutomaticNoticeAllowed(name: string): Promise<void> {
	await assertNotificationOpen();
	if (await automaticNoticeSuppressed(name))
		throw new NotificationNotSentError('Automatic notice waits for the session pause gate.');
}
