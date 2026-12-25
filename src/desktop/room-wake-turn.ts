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
 * An unknown Codex turn is checked against its session log: an open turn that wrote within
 * `quietMs` is still working. Without a readable log the turn stays unknown and the alarm says so.
 */
export async function wakeTurn(
	agent: TeamAgent,
	launch: OwnedLaunch,
	{ paused, reportsIdle, now, quietMs }: WakeTurnContext,
): Promise<WakeTurn | undefined> {
	const { slug, provider } = agent;
	if (agent.providerTurn === 'busy') return undefined;
	const log =
		provider === 'codex'
			? await currentCodexTurnLog(slug, launch.nonce, launch.since).catch(() => undefined)
			: undefined;
	if (agent.providerTurn === 'unknown' && log && !log.ended && now - log.lastWriteAt < quietMs)
		return undefined;
	// A seat stopped by its limit mid-task still reports the status it last set.
	const limited = log?.ended === true && log.limit !== undefined;
	if (!paused && !reportsIdle && !limited) return undefined;
	if (paused && agent.providerTurn !== 'unknown' && !log?.ended) {
		const idle = await idleTurnEvidence(provider, slug, launch.nonce).catch(() => undefined);
		if (!idle) return undefined;
	}
	if (limited) return 'usage-limit';
	return agent.providerTurn === 'unknown' ? 'unknown' : 'known';
}
