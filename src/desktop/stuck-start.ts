import type { LaunchPhaseView, OwnedLaunch } from '../launch-phase-model.ts';
import type { TeamAgent } from './types.ts';

import { idleTurnEvidence } from '../provider-turn.ts';

/**
 * How long a session may take to begin its first turn. Fifteen of one teammate's last 17 starts
 * needed 7 to 17 seconds; the two others, 5 and 18 minutes, stood at a question in the pane.
 */
const STUCK_START_MS = 2 * 60_000;

export const STUCK_START_TEXT = "Hasn't started. Look at its pane.";
export const STUCK_START_TITLE =
	'It has begun no work since its start. The provider may be asking something in its pane, such as whether to trust hooks or a folder, a sign-in, an account switch or a usage limit. Summon answers nothing there.';

/**
 * Whether an owned session still stands at its start: long since started, not confirmed, and no
 * turn that runs or has ended. Codex reports its session only when the first turn begins, and
 * without a daemon that turn reads as unknown, so for Codex only Connecting counts.
 */
export async function stuckAtStart(
	{ provider, slug }: Pick<TeamAgent, 'provider' | 'slug'>,
	start: OwnedLaunch,
	launch: LaunchPhaseView,
	turn: TeamAgent['providerTurn'],
): Promise<boolean> {
	if (Date.now() - Date.parse(start.since) < STUCK_START_MS) return false;
	if (launch.phase === 'startup' || turn === 'busy') return false;
	if (provider === 'codex' && launch.phase !== 'connecting') return false;
	return (
		(await idleTurnEvidence(provider, slug, start.nonce).catch(() => undefined)) === undefined
	);
}
