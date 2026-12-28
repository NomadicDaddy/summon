import type { AgentActivity } from '../agent-activity.ts';
import type { CodexTurnPhase } from '../codex-turn-rpc.ts';
import type { OwnedLaunch } from '../launch-phase-model.ts';
import type { ModelInfo } from '../model-info.ts';
import type { Presence } from '../session-presence.ts';
import type { AgentRecord } from '../store.ts';
import type { TeamAgent, TeamEvent } from './types.ts';

import { readActivity } from '../agent-activity.ts';
import { claudeConfigDirectory } from '../claude-config.ts';
import { claudeTurn } from '../claude-turn-state.ts';
import { currentCodexTurnLog } from '../codex-turn-log.ts';
import { canManageHeadDown } from '../head-down-access.ts';
import { headDownView } from '../head-down-model.ts';
import { currentKiloProviderLimit } from '../kilo-provider-limit.ts';
import { observeGrokSession } from '../launch-phase.ts';
import { deliveryStatus } from '../mail-session.ts';
import { memberLabel } from '../member-role.ts';
import { refreshModelInfo } from '../provider-model-info.ts';
import { providerTurn } from '../provider-turn.ts';
import { responseStatusView } from '../response-watchdog-store.ts';
import { readRest } from '../rest.ts';
import { roomProgress } from '../room-progress.ts';
import { avatarFor } from './avatar.ts';
import { heldStatus } from './external-presence.ts';
import { ownedLaunchView } from './launch-phase-view.ts';
import { unreadMailCount } from './mail-count.ts';
import { STUCK_START_TEXT } from './stuck-start-text.ts';
import { stuckAtStart } from './stuck-start.ts';

type SnapshotSession = { agent: TeamAgent; launch: OwnedLaunch };

export interface SnapshotContext {
	sessions: ReadonlyMap<string, SnapshotSession>;
	reported: Set<string>;
	emit: (event: TeamEvent) => void;
	startedAt: string;
	selected: string;
}

/**
 * Claude's turn record for the compacting mark. An unreadable record hides only the mark:
 * providerTurn reads it as 'unknown', so Stop asks and the row stays whole rather than "cannot
 * load". The fault is reported once, until the record reads cleanly again.
 */
async function nativeClaudeTurn(context: SnapshotContext, slug: string, nonce: string) {
	const key = `claude-turn:${slug}`;
	try {
		const value = await claudeTurn(slug, nonce);
		context.reported.delete(key);
		return value;
	} catch {
		if (!context.reported.has(key)) {
			context.reported.add(key);
			context.emit({
				type: 'error',
				source: 'claude-turn',
				slug,
				message:
					'Claude turn record could not be read; Stop asks before ending this session.',
			});
		}
		return undefined;
	}
}

function heldView(held: Map<string, Presence | undefined>, slug: string) {
	if (!held.has(slug)) return { status: 'offline' as const };
	const presence = held.get(slug);
	return {
		status: heldStatus(presence),
		...(presence
			? { presence: { observedAt: presence.observedAt, reason: presence.reason } }
			: {}),
	};
}

async function observeGrokPhase(
	context: SnapshotContext,
	slug: string,
	session: SnapshotSession | undefined,
	activity: AgentActivity | undefined,
	modelInfo: ModelInfo | undefined,
): Promise<AgentActivity | undefined> {
	const phaseError = `launch:${slug}`;
	if (
		session?.agent.status === 'running' &&
		session.agent.provider === 'grok' &&
		activity?.nonce === session.launch.nonce &&
		activity.launch?.phase === 'connecting'
	) {
		try {
			const updated = await observeGrokSession(
				slug,
				session.launch.nonce,
				modelInfo,
				() => context.sessions.get(slug) === session && session.agent.status === 'running',
			);
			context.reported.delete(phaseError);
			return updated;
		} catch {
			if (!context.reported.has(phaseError)) {
				context.reported.add(phaseError);
				context.emit({
					type: 'error',
					source: 'launch',
					slug,
					message: 'Launch phase update could not be saved; current status retained.',
				});
			}
		}
	} else context.reported.delete(phaseError);
	return activity;
}

async function observeOwnedRow(
	context: SnapshotContext,
	slug: string,
	session: SnapshotSession | undefined,
	activity: AgentActivity | undefined,
	codexPhase: CodexTurnPhase | undefined,
) {
	const current = !session || activity?.nonce === session.launch.nonce ? activity : undefined;
	const launch =
		session?.agent.status === 'running' ? ownedLaunchView(session.launch, activity) : undefined;
	const native =
		session?.agent.status === 'running' &&
		session.agent.provider === 'claude' &&
		current?.nonce === session.launch.nonce
			? await nativeClaudeTurn(context, slug, session.launch.nonce)
			: undefined;
	const turn =
		session?.agent.status === 'running' && context.sessions.get(slug) === session
			? session.agent.provider === 'codex'
				? codexPhase === 'idle'
					? undefined
					: (codexPhase ?? 'unknown')
				: await providerTurn(session.agent.provider, slug, session.launch.nonce)
			: undefined;
	return { current, launch, native, turn };
}

/** What a session that never began to work shows in place of a status, reported once per launch. */
async function stuckStartView(
	context: SnapshotContext,
	slug: string,
	session: SnapshotSession | undefined,
	launch: TeamAgent['launch'],
	turn: TeamAgent['providerTurn'],
): Promise<Pick<TeamAgent, 'activity' | 'stuckStart' | 'workingOn'>> {
	if (!session || !launch) return {};
	if (!(await stuckAtStart(session.agent, session.launch, launch, turn))) return {};
	const key = `stuck-start:${session.launch.nonce}`;
	if (!context.reported.has(key)) {
		context.reported.add(key);
		context.emit({
			type: 'error',
			source: 'launch',
			slug,
			message: `Has begun no work since its start at ${session.launch.since} (${launch.phase}). Its pane may be asking something.`,
		});
	}
	return { activity: 'needs-user', stuckStart: true, workingOn: STUCK_START_TEXT };
}

async function observeProviderLimit(
	slug: string,
	record: AgentRecord,
	session: SnapshotSession | undefined,
): Promise<Pick<TeamAgent, 'providerLimit' | 'providerLimitError'>> {
	if (session?.agent.status !== 'running') return {};
	const { nonce, since } = session.launch;
	const { provider } = session.agent;
	try {
		let providerLimit: TeamAgent['providerLimit'];
		if (provider === 'kilo')
			providerLimit = await currentKiloProviderLimit(slug, nonce, since, record);
		else if (provider === 'codex')
			providerLimit = (await currentCodexTurnLog(slug, nonce, since))?.limit;
		return providerLimit ? { providerLimit } : {};
	} catch {
		return { providerLimitError: true };
	}
}

export async function projectTeamAgent(
	context: SnapshotContext,
	slug: string,
	record: AgentRecord,
	session: SnapshotSession | undefined,
	held: Map<string, Presence | undefined>,
	codexPhase: CodexTurnPhase | undefined,
): Promise<TeamAgent> {
	const observed = await readActivity(slug);
	const headDown = await headDownView(slug);
	// The roster observes committed state; wake and stop paths revalidate under the lock.
	const rest = await readRest(slug);
	const unreadMail = await unreadMailCount(slug);
	const avatar = await avatarFor(slug);
	const modelInfo = await refreshModelInfo(slug, record);
	const activity = await observeGrokPhase(context, slug, session, observed, modelInfo);
	const { current, launch, native, turn } = await observeOwnedRow(
		context,
		slug,
		session,
		activity,
		codexPhase,
	);
	const { providerLimit, providerLimitError } = await observeProviderLimit(slug, record, session);
	const progress = await roomProgress(slug);
	const noticeHold =
		session?.agent.status === 'running' &&
		session.agent.provider === 'claude' &&
		context.sessions.get(slug) === session
			? (await deliveryStatus(slug, session.launch.nonce).catch(() => undefined))?.noticeHold
			: undefined;
	return {
		...(session?.agent.status === 'running'
			? await responseStatusView(slug, session.launch.nonce)
			: {}),
		...(session?.agent ?? {
			slug,
			name: record.name,
			provider: record.provider,
			cwd: record.cwd,
			...(record.provider === 'claude'
				? {
						claudeConfigDir: claudeConfigDirectory(record),
						claudeConfigInherited: record.claudeConfigDir === undefined,
					}
				: {}),
			...heldView(held, slug),
		}),
		workingOn: current?.workingOn ?? '',
		...(context.sessions.get(slug) === session && native?.attached && native.compactions > 0
			? { nativeCompacting: true as const }
			: {}),
		...(turn ? { providerTurn: turn } : {}),
		...(providerLimit ? { providerLimit } : {}),
		...(providerLimitError ? { providerLimitError: true as const } : {}),
		...(launch ? { launch } : {}),
		name: memberLabel(record),
		memberType: record.memberType ?? 'teammate',
		...(headDown ? { headDown } : {}),
		canManageHeadDown: await canManageHeadDown(slug),
		...(modelInfo ? { modelInfo } : {}),
		...(progress ? { roomProgress: progress } : {}),
		...(noticeHold ? { noticeHold } : {}),
		...(rest?.mode === 'ready' && (!session || rest.nonce === session.launch.nonce)
			? { restConfirmation: rest.id }
			: {}),
		ownedSession: session?.agent.status === 'running',
		...(record.hibernation?.active ? { status: 'hibernated' as const } : {}),
		expertise: record.expertise,
		domain: record.domain ?? '',
		coveredBy: record.backup ?? '',
		activity: current?.state ?? 'idle',
		...((current?.state ?? 'idle') === 'idle'
			? await stuckStartView(context, slug, session, launch, turn)
			: {}),
		unreadMail,
		...(avatar ? { avatar } : {}),
	};
}
