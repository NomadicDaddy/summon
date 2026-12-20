import { release } from 'node:os';

import type { TeamAgent, TeamSnapshot } from './types.ts';

import { codexRosterTurns } from '../codex-turn.ts';
import { isAgentRunning } from '../session-lock.ts';
import { listAgentSlugs, loadAgent } from '../store.ts';
import { retainAvatars } from './avatar.ts';
import { externalPresence } from './external-presence.ts';
import { pinManagers } from './roster-order.ts';
import { projectTeamAgent, type SnapshotContext } from './team-snapshot-row.ts';

/**
 * Members this window has no session for whose launch lock is held, with their presence from one
 * shared snapshot. The guard decides Start; presence decides only whether the row may read online.
 */
async function heldElsewhere(slugs: Set<string>, context: SnapshotContext) {
	const members: { slug: string; provider: string }[] = [];
	for (const slug of slugs) {
		if (context.sessions.has(slug) || !(await isAgentRunning(slug))) continue;
		const record = await loadAgent(slug).catch(() => undefined);
		members.push({ provider: record?.provider ?? 'unknown', slug });
	}
	const presence = await externalPresence(members);
	return new Map(members.map(({ slug }) => [slug, presence.get(slug)]));
}

async function addSnapshotMember(
	context: SnapshotContext,
	agents: TeamAgent[],
	slug: string,
	held: Awaited<ReturnType<typeof heldElsewhere>>,
	codexSessions: SnapshotContext['sessions'],
	codex: Awaited<ReturnType<typeof codexRosterTurns>>,
): Promise<void> {
	const entry = `${slug}.json`;
	const session = context.sessions.get(slug);
	try {
		const record = await loadAgent(slug);
		if (!record) {
			if (session?.agent.status !== 'running') return;
			throw new Error('Registration is unavailable for an owned running session.');
		}
		const codexPhase = codexSessions.get(slug) === session ? codex.get(slug) : 'unknown';
		agents.push(await projectTeamAgent(context, slug, record, session, held, codexPhase));
		context.reported.delete(entry);
	} catch (error: unknown) {
		if (session?.agent.status === 'running' && context.sessions.get(slug) === session) {
			agents.push({
				...session.agent,
				ownedSession: true,
				observationUnavailable: true,
			});
		}
		if (!context.reported.has(entry)) {
			context.reported.add(entry);
			context.emit({
				type: 'error',
				message: `Cannot load ${entry}: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}
}

export function teamWindowsPty(): TeamSnapshot['windowsPty'] {
	const buildNumber = Number(release().split('.')[2]);
	if (process.platform !== 'win32' || !Number.isSafeInteger(buildNumber)) return undefined;
	return { backend: buildNumber >= 18309 ? 'conpty' : 'winpty', buildNumber };
}

export async function teamSnapshot(context: SnapshotContext): Promise<TeamSnapshot> {
	const agents: TeamAgent[] = [];
	const slugs = new Set([
		...(await listAgentSlugs()),
		...[...context.sessions]
			.filter(([, session]) => session.agent.status === 'running')
			.map(([slug]) => slug),
	]);
	retainAvatars(slugs);
	const held = await heldElsewhere(slugs, context);
	const codexSessions = new Map(
		[...context.sessions].filter(
			([, session]) =>
				session.agent.status === 'running' && session.agent.provider === 'codex',
		),
	);
	const codex = await codexRosterTurns(
		[...codexSessions].map(([name, session]) => ({ name, nonce: session.launch.nonce })),
	);
	for (const slug of slugs)
		await addSnapshotMember(context, agents, slug, held, codexSessions, codex);
	const windowsPty = teamWindowsPty();
	return {
		startedAt: context.startedAt,
		agents: pinManagers(agents),
		selected: context.selected,
		...(windowsPty ? { windowsPty } : {}),
	};
}
