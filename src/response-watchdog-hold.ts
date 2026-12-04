import type { ResponseSuspension } from './response-watchdog-model.ts';
import type { RestState } from './rest.ts';

import { communicationState } from './communication-state.ts';
import { headDownView } from './head-down-model.ts';
import { isHibernated } from './hibernation.ts';
import { operatorViewing } from './operator-view.ts';
import { responseInventory } from './response-watchdog-inventory.ts';
import { readRest } from './rest.ts';

function recoveredConflict(rest: RestState | undefined, nonce: string, headDownId: string) {
	return rest?.mode === 'awake' && rest.nonce === nonce && rest.headDownConflict === headDownId
		? rest.id
		: undefined;
}

export async function observeResponseSuspension(
	name: string,
	nonce: string,
	previous: ResponseSuspension | undefined,
): Promise<ResponseSuspension> {
	if ((await communicationState()).paused) return { reason: 'communications-halted' };
	if (await isHibernated(name)) return { reason: 'hibernated' };
	const headDown = await headDownView(name);
	const rest = await readRest(name);
	if (headDown?.phase !== 'active') {
		if (await operatorViewing(name)) return { reason: 'operator-view' };
		return { reason: rest?.mode === 'ready' || rest?.mode === 'stopped' ? 'rest' : 'unknown' };
	}
	const legacyConflict = recoveredConflict(rest, nonce, headDown.id);
	const observedAt = Date.now();
	// Head-down can last hours. Share a bounded snapshot across the receiver's ordinary scans.
	if (
		previous?.reason === 'head-down' &&
		previous.headDownId === headDown.id &&
		previous.legacyConflict === legacyConflict &&
		observedAt >= previous.observedAt &&
		observedAt - previous.observedAt < 60_000
	)
		return previous;
	const inventory = await responseInventory(name, nonce, true).catch(() => ({
		targets: [],
		failures: ['inventory'],
	}));
	const addressed = inventory.targets.filter((target) => target.source !== 'readiness').length;
	const previousWaiting =
		previous?.reason === 'head-down' && previous.headDownId === headDown.id
			? previous.waitingSince
			: undefined;
	return {
		reason: 'head-down',
		headDownId: headDown.id,
		observedAt,
		addressed,
		...(addressed ? { waitingSince: Math.min(previousWaiting ?? observedAt, observedAt) } : {}),
		inventoryIncomplete: inventory.failures.length > 0,
		...(legacyConflict ? { legacyConflict } : {}),
	};
}

export async function legacyWorkStillWaiting(name: string, nonce: string, conflict: string) {
	if ((await communicationState()).paused || (await isHibernated(name))) return false;
	const sameConflict = async () => {
		const headDown = await headDownView(name);
		return (
			headDown?.phase === 'active' &&
			recoveredConflict(await readRest(name), nonce, headDown.id) === conflict
		);
	};
	if (!(await sameConflict())) return false;
	const { targets } = await responseInventory(name, nonce, true);
	return targets.some((target) => target.source !== 'readiness') && (await sameConflict());
}
