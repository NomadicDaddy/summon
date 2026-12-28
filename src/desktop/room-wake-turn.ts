import type { OwnedLaunch } from '../launch-phase-model.ts';
import type { TeamAgent } from './types.ts';

import { currentCodexTurnLog } from '../codex-turn-log.ts';
import { idleTurnEvidence } from '../provider-turn.ts';

export type WakeTurn = 'known' | 'unknown' | 'usage-limit';

interface WakeTurnContext {
	paused: boolean;
	reportsIdle: boolean;
	now: number;
	quietMs: number;
}

/**
 * Whether a seat's turn lets the Room wake alarm consider it, or undefined while it may be working.
 * When the turn is unknown, a seat that reports itself busy is believed, paused or not. A Codex turn
 * that is open in its session log and wrote within `quietMs` is still working, also while the row,
 * which can be 15 seconds old, still shows the idle time before it.
 */
export async function wakeTurn(
	agent: TeamAgent,
	launch: OwnedLaunch,
	{ paused, reportsIdle, now, quietMs }: WakeTurnContext,
): Promise<WakeTurn | undefined> {
	const { slug, provider } = agent;
	if (agent.providerTurn === 'busy') return undefined;
	const unknown = agent.providerTurn === 'unknown';
	const log =
		provider === 'codex'
			? await currentCodexTurnLog(slug, launch.nonce, launch.since).catch(() => undefined)
			: undefined;
	if (log && !log.ended && now - log.lastWriteAt < quietMs) return undefined;
	// A seat stopped by its limit mid-task still reports the status it last set.
	const limited = log?.ended === true && log.limit !== undefined;
	if (limited) return 'usage-limit';
	if (!reportsIdle && (unknown || !paused)) return undefined;
	if (unknown) return 'unknown';
	if (paused && !log?.ended) {
		const idle = await idleTurnEvidence(provider, slug, launch.nonce).catch(() => undefined);
		if (!idle) return undefined;
	}
	return 'known';
}
