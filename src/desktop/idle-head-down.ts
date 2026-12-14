import type { Team } from './team.ts';
import type { TeamAgent } from './types.ts';

import { readActivity } from '../agent-activity.ts';
import { flushIdleHeadDownRelease, releaseIdleHeadDown } from '../head-down-idle-release.ts';
import { idleTurnEvidence } from '../provider-turn.ts';

export const HEAD_DOWN_IDLE_MS = 3 * 60_000;
const MAX_OBSERVATION_GAP_MS = 60_000;

export function observeIdleHeadDown(team: Team) {
	const idle = new Map<string, { evidence: string; since: number; last: number }>();
	return async (agent: TeamAgent, now: number): Promise<void> => {
		const { slug, headDown } = agent;
		const session = team.sessions.get(slug);
		if (headDown?.phase !== 'active' || !session) {
			idle.delete(slug);
			await flushIdleHeadDownRelease(slug);
			return;
		}
		const nonce = session.launch.nonce;
		const running = (): boolean =>
			!team.closing &&
			!session.stopRequested &&
			team.sessions.get(slug) === session &&
			session.agent.status === 'running';
		const evidence = async (): Promise<string | undefined> => {
			if (!running() || agent.observationUnavailable) return;
			const activity = await readActivity(slug).catch(() => undefined);
			if (activity?.nonce !== nonce || activity.launch) return;
			const turn = await idleTurnEvidence(agent.provider, slug, nonce).catch(() => undefined);
			if (!turn || !running()) return;
			if ((await readActivity(slug).catch(() => undefined))?.updatedAt !== activity.updatedAt)
				return;
			return `${nonce}:${headDown.id}:${activity.updatedAt}:${turn}`;
		};
		const observed = await evidence();
		if (!observed) {
			idle.delete(slug);
			return;
		}
		const previous = idle.get(slug);
		const continuous =
			previous?.evidence === observed &&
			now - previous.last <= MAX_OBSERVATION_GAP_MS &&
			now >= previous.last;
		const since = continuous ? previous.since : now;
		idle.set(slug, { evidence: observed, since, last: now });
		if (now - since >= HEAD_DOWN_IDLE_MS)
			await releaseIdleHeadDown(
				slug,
				headDown.id,
				nonce,
				now - since,
				async () => (await evidence()) === observed,
			);
	};
}
