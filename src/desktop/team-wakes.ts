import { setTimeout as delay } from 'node:timers/promises';

import type { LocalEvent } from '../local-room.ts';
import type { Team } from './team.ts';

import { humanOrHeadDownSteering } from '../automatic-interruptions.ts';
import { automaticNoticePause } from '../automatic-notice.ts';
import { cachedLocalEvents } from '../local-room.ts';
import { optionalText } from '../mail-files.ts';
import { splitManagers } from '../managers-first.ts';
import { restMentionStartGate } from '../rest.ts';
import { localCursorPath, roomCursor } from '../room-cursor.ts';
import { groupWakeTargets } from '../room-groups.ts';
import { answerRecipient } from '../room-question.ts';
import { startableNames } from '../room-wake.ts';
import { listAgentSlugs, loadAgent } from '../store.ts';
import {
	clearMentionStart,
	clearMentionWake,
	MentionStartRetentionError,
	queueMentionWake,
	readPendingMentionWake,
} from './mention-wakes.ts';
import { clearWakeError, reportWakeError, retainFailedMention } from './team-wake-errors.ts';

const START_WORKERS = 4;
/** How long the others wait for a PM whose start is stuck. */
const PM_HEAD_START_MS = 2000;

async function roomStartTargets(
	team: Team,
	event: LocalEvent,
	slugs: string[],
	history?: readonly LocalEvent[],
): Promise<Set<string>> {
	const recipient = event.answer
		? answerRecipient(event, history ?? (await cachedLocalEvents()))
		: undefined;
	const targets = new Set(startableNames(event, slugs));
	if (recipient && slugs.includes(recipient)) targets.add(recipient);
	const running = (slug: string): boolean => team.sessions.get(slug)?.agent.status === 'running';
	for (const slug of groupWakeTargets(event, slugs, running)) targets.add(slug);
	return targets;
}

/**
 * Starts the PM first, then the others side by side, so neither a stuck start nor a failed one holds
 * the rest up (Phillip #119146).
 */
export async function wakeTeamMentions(team: Team, event: LocalEvent): Promise<void> {
	const failures: unknown[] = [];
	const wake = async (slug: string): Promise<void> => {
		try {
			if ((await startRoomTarget(team, slug, event, 'mention')) === 'running')
				await clearWakeError(`${slug} mention wake`, slug);
		} catch (error: unknown) {
			if (error instanceof MentionStartRetentionError) {
				failures.push(error);
				return;
			}
			try {
				const notify = await humanOrHeadDownSteering(event, slug).catch(() => false);
				await retainFailedMention(team, slug, event.id, error, notify);
			} catch (persistError: unknown) {
				failures.push(persistError);
			}
		}
	};
	const { managers, others } = await splitManagers(
		await roomStartTargets(team, event, await listAgentSlugs()),
	);
	const managerWakes = Promise.all(managers.map(wake));
	if (managers.length && others.length)
		await Promise.race([managerWakes, delay(PM_HEAD_START_MS, undefined, { ref: false })]);
	const queue = others.values();
	await Promise.all(
		Array.from({ length: START_WORKERS }, async () => {
			for (const slug of queue) await wake(slug);
		}),
	);
	await managerWakes;
	await team.flushPendingMentionWakes();
	if (failures.length)
		throw new AggregateError(failures, 'Could not retain failed mention wakes.');
}

export async function startRoomTarget(
	team: Team,
	slug: string,
	event: LocalEvent,
	reason: 'mention' | 'recovery',
	retainOnBusy = true,
): Promise<'running' | 'handled' | 'deferred'> {
	const record = await loadAgent(slug);
	if (record?.hibernation?.active) {
		team.error(`${slug} was not woken: hibernated by the operator.`, slug);
		return 'handled';
	}
	if (
		reason === 'recovery' &&
		(event.sender.kind === 'agent' ||
			(record?.provider !== 'grok' && record?.provider !== 'kilo'))
	)
		return 'handled';
	const gate = await restMentionStartGate(slug);
	const running = team.sessions.get(slug)?.agent.status === 'running';
	// The rest scan wakes a resting seat that runs. One that confirmed rest before the window
	// closed does not run any more, and only a start here brings it back.
	if (gate === 'rest' || (gate === 'ready' && running)) return 'handled';
	if (gate === 'busy') {
		if (retainOnBusy) {
			try {
				await queueMentionWake(slug, event.id, false, reason);
			} catch (error: unknown) {
				throw new MentionStartRetentionError(error);
			}
		}
		return 'deferred';
	}
	if (gate === 'uncertain' && !running) {
		team.error(
			`${slug} was not woken: inspect the failed rest resume and start the seat manually.`,
			slug,
		);
		return 'handled';
	}
	if ((await humanOrHeadDownSteering(event, slug)) && running && record?.provider === 'kilo') {
		const cursor = roomCursor((await optionalText(localCursorPath(slug))) ?? '0');
		if (cursor < event.id) await queueMentionWake(slug, event.id);
	}
	if (gate === 'uncertain') return 'running';
	await team.start(slug, false, reason);
	return team.sessions.get(slug)?.agent.status === 'running' ? 'running' : 'handled';
}

export async function flushTeamMentionWakes(team: Team): Promise<void> {
	const failures: unknown[] = [];
	try {
		await team.syncHibernation();
	} catch (error: unknown) {
		failures.push(error);
	}
	for (const slug of await listAgentSlugs()) {
		try {
			if (await flushTarget(team, slug)) await clearWakeError(`${slug} pending wake`, slug);
		} catch (error: unknown) {
			const pending = await readPendingMentionWake(slug).catch(() => undefined);
			try {
				await reportWakeError(team, `${slug} pending wake`, error, slug, pending?.through);
			} catch (persistError: unknown) {
				failures.push(persistError);
			}
		}
	}
	if (failures.length)
		throw new AggregateError(failures, 'Could not retain pending wake errors.');
}

async function flushTarget(team: Team, slug: string): Promise<boolean> {
	const pause = await automaticNoticePause(slug);
	if (pause && pause !== 'hibernated') return false;
	const pending = await readPendingMentionWake(slug);
	if (!pending || pending.through === 0) return false;
	if (pause === 'hibernated') {
		if (pending.start) await clearMentionStart(slug, pending.start.id);
		return false;
	}
	const cursor = roomCursor((await optionalText(localCursorPath(slug))) ?? '0');
	if (cursor >= pending.through) {
		const gate = await restMentionStartGate(slug);
		if (gate === 'ready' || gate === 'rest' || gate === 'busy') return false;
		await clearMentionWake(slug, cursor);
		return true;
	}
	const start = pending.start;
	if (start) {
		// Retry only a recorded start. Ordinary pending wakes still belong to the receiver.
		if (cursor < start.id) {
			const history = await cachedLocalEvents();
			const event = history.find(({ id }) => id === start.id);
			if (!event) throw new Error('Deferred Room start refers to an unavailable event.');
			if ((await roomStartTargets(team, event, [slug], history)).has(slug)) {
				const result = await startRoomTarget(team, slug, event, start.reason, false);
				if (result === 'deferred') return false;
			}
		}
		await clearMentionStart(slug, start.id);
	}
	// Every supported launch uses its receiver; pending mention retention clears only after reading.
	return false;
}
