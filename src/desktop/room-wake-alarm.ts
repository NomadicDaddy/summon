import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { Team } from './team.ts';
import type { TeamAgent, TeamEvent } from './types.ts';

import { readActivity } from '../agent-activity.ts';
import { automaticNoticeSuppression } from '../automatic-notice.ts';
import { communicationState } from '../communication-state.ts';
import { cachedLocalEvents } from '../local-room.ts';
import { atomicWrite, optionalText } from '../mail-files.ts';
import { sendMessage } from '../mailbox.ts';
import { idleTurnEvidence } from '../provider-turn.ts';
import { roomWakeImmediate, roomWorkAddresses } from '../room-wake.ts';
import { appendRuntimeFault, readRuntimeFaults } from '../runtime-faults.ts';
import { readRoomWakeFaultRecipient } from '../team-settings.ts';
import { teamWindowRuntime } from '../team-startup.ts';
import { latestWakeDecision } from '../wake-decision.ts';
import { coveringRoomWakeOutcome } from '../wake-delivery-store.ts';
import { activeWakeReadBoundary, wakeRoomReadThrough } from '../wake-read-boundary.ts';
import { observeIdleHeadDown } from './idle-head-down.ts';

const ageMs = 15 * 60_000;
const source = 'room-wake-alarm';
const episode = z
	.object({
		id: z.uuid(),
		nonce: z.string(),
		target: z.number(),
		slug: z.string(),
		name: z.string(),
		condition: z.enum([
			'waiting',
			'checkpoint',
			'submitted',
			'uncertain',
			'unknown',
			'head-down',
			'rest',
		]),
		recipient: z.string().optional(),
		detail: z.string().max(1000),
		body: z.string().max(2000).optional(),
	})
	.strict();
type Episode = z.infer<typeof episode>;
const episodes = z.object({
	active: z.record(z.string(), episode),
	outbox: z.record(z.string(), episode),
});
type Episodes = z.infer<typeof episodes>;

async function inspect(
	session: NonNullable<ReturnType<Team['sessions']['get']>>,
	slug: string,
	events: Awaited<ReturnType<typeof cachedLocalEvents>>,
	now: number,
	paused: boolean,
) {
	const nonce = session.launch.nonce;
	const committed = await wakeRoomReadThrough(slug);
	const own = new Set(
		events
			.filter((event) => event.sender.kind === 'agent' && event.sender.id === slug)
			.map(({ id }) => id),
	);
	const oldest = events.find(
		(event) =>
			event.id > committed &&
			event.source === 'local' &&
			!own.has(event.id) &&
			(paused ? roomWorkAddresses(event, slug, own) : roomWakeImmediate(slug, [event], own)),
	);
	if (!oldest || now - Date.parse(oldest.at) < ageMs) return;
	const [delivery, packet, decision] = await Promise.all([
		coveringRoomWakeOutcome(slug, nonce, oldest.id).catch(() => null),
		activeWakeReadBoundary(slug, Date.parse(session.launch.since)).catch(() => undefined),
		latestWakeDecision(slug, nonce).catch(() => undefined),
	]);
	const covering =
		packet && packet.sources.room.from < oldest.id && packet.sources.room.through >= oldest.id;
	const condition: Episode['condition'] = covering
		? 'checkpoint'
		: delivery === null
			? 'unknown'
			: delivery?.state === 'provider-submitted'
				? 'submitted'
				: delivery?.state === 'uncertain'
					? 'uncertain'
					: 'waiting';
	const evidence = covering
		? `checkpoint ${packet.id} in progress through #${packet.sources.room.through}`
		: delivery === null
			? 'Room delivery evidence unavailable'
			: delivery?.state === 'provider-submitted'
				? `Room notice through #${delivery.through} submitted, awaiting committed read`
				: delivery?.state === 'uncertain'
					? `Room notice through #${delivery.through} has an uncertain submission`
					: 'no covering Room notice submitted';
	const check = decision
		? `${decision.check.stage} / ${decision.check.result} at ${new Date(decision.lastAt).toISOString()}`
		: 'absent';
	return {
		target: oldest.id,
		condition,
		freshSubmission: delivery?.state === 'provider-submitted' && now - delivery.at < ageMs,
		detail: `${slug} has addressed Room work at #${oldest.id}, waiting at least 15 minutes. Committed through #${committed}. ${evidence}. Latest receiver decision: ${check}.`,
	} satisfies Pick<Episode, 'target' | 'condition' | 'detail'> & { freshSubmission: boolean };
}

/** Window-owned inspection and durable escalation. It never supplies input to a seat. */
export function createRoomWakeAlarm(team: Team, show: (event: TeamEvent) => void) {
	const path = teamWindowRuntime('room-wake-alarm.json');
	let lastScan = 0;
	const displayed = new Map<string, string>();
	const reported = new Set<string>();
	const closing = () => team.closing;
	const idleHeadDown = observeIdleHeadDown(team);
	return async (
		loadAgents: () => Promise<readonly TeamAgent[]>,
		now = Date.now(),
	): Promise<void> => {
		if (now - lastScan < 30_000 || closing() || (await communicationState()).paused) return;
		lastScan = now;
		const raw = await optionalText(path);
		const state: Episodes = raw
			? episodes.parse(JSON.parse(raw) as unknown)
			: { active: {}, outbox: {} };
		const recipient = await readRoomWakeFaultRecipient().catch(() => null);
		const active = new Map(Object.entries(state.active));
		const outbox = new Map(Object.entries(state.outbox));
		const running = new Set<string>();
		const inventory = await Promise.all([loadAgents(), cachedLocalEvents()]).catch(
			() => undefined,
		);
		const serialize = () =>
			JSON.stringify({
				active: Object.fromEntries(active),
				outbox: Object.fromEntries(outbox),
			});
		const save = () => atomicWrite(path, serialize());
		for (const agent of inventory?.[0] ?? []) {
			const slug = agent.slug;
			await idleHeadDown(agent, now).catch((error: unknown) =>
				team.error(error, slug, source),
			);
			const session = team.sessions.get(slug);
			if (!session || session.agent.status !== 'running') continue;
			running.add(slug);
			const current = active.get(slug);
			if (
				current &&
				(current.nonce !== session.launch.nonce ||
					(await wakeRoomReadThrough(slug)) >= current.target)
			)
				active.delete(slug);
			const activity = await readActivity(slug).catch(() => undefined);
			if (
				activity?.nonce !== session.launch.nonce ||
				activity.launch ||
				agent.providerTurn ||
				session.stopRequested ||
				agent.observationUnavailable
			)
				continue;
			const pause = await automaticNoticeSuppression(slug);
			if (pause !== undefined && pause !== 'head-down' && pause !== 'rest') continue;
			if (!pause && activity.state !== 'idle') continue;
			if (
				pause &&
				!(await idleTurnEvidence(agent.provider, slug, session.launch.nonce).catch(
					() => undefined,
				))
			)
				continue;
			const observed =
				inventory &&
				(await inspect(session, slug, inventory[1], now, pause !== undefined).catch(
					() => undefined,
				));
			if (!observed) continue;
			if (
				closing() ||
				team.sessions.get(slug) !== session ||
				(await readActivity(slug))?.updatedAt !== activity.updatedAt ||
				(await wakeRoomReadThrough(slug)) >= observed.target ||
				(await automaticNoticeSuppression(slug)) !== pause
			)
				continue;
			let pending = active.get(slug);
			const { freshSubmission, ...evidence } = observed;
			const diagnosis: Pick<Episode, 'target' | 'condition' | 'detail'> = {
				...evidence,
				condition: pause ?? evidence.condition,
			};
			if (pending?.target === observed.target) {
				pending = { ...pending, ...diagnosis, name: agent.name };
				active.set(slug, pending);
			} else {
				if (freshSubmission) continue;
				pending = {
					...diagnosis,
					slug,
					name: agent.name,
					nonce: session.launch.nonce,
					id: randomUUID(),
					...(recipient ? { recipient } : {}),
				};
				active.set(slug, pending);
				outbox.set(pending.id, pending);
				await save();
			}
			display(pending, show, displayed);
		}
		if (inventory)
			for (const slug of active.keys()) if (!running.has(slug)) active.delete(slug);
		for (const pending of outbox.values()) {
			if (closing() || (await communicationState()).paused) break;
			if (!displayed.has(pending.id)) display(pending, show, displayed);
			try {
				await publish(pending, team.startedAt, recipient, save);
				outbox.delete(pending.id);
				await save();
			} catch {
				// One unavailable copy cannot prevent the other seats' alerts.
				if (!reported.has(pending.id)) {
					reported.add(pending.id);
					team.error(
						`The Window couldn't record or send the missed-notice alert for ${pending.name}. It will try again.`,
						pending.slug,
						source,
					);
				}
			}
		}
		const retained = new Set([...active.values(), ...outbox.values()].map(({ id }) => id));
		for (const id of displayed.keys()) if (!retained.has(id)) displayed.delete(id);
		for (const id of reported) if (!outbox.has(id)) reported.delete(id);
		if (raw !== serialize() && (raw || retained.size)) await save();
	};
}

const alertText = (pending: Episode) => `${pending.detail} Episode ${pending.id}.`;

function display(
	pending: Episode,
	show: (event: TeamEvent) => void,
	displayed: Map<string, string>,
) {
	let action = 'Their notices may not be arriving. Check whether their window is responding.';
	switch (pending.condition) {
		case 'head-down':
			action =
				'Their notices are held during head-down. Check whether they need to return to Normal.';
			break;
		case 'rest':
			action = 'Their notices are held while they rest. Check whether they need to be woken.';
			break;
		case 'checkpoint':
			action = 'Their checkpoint is still open. Check whether they can finish it.';
			break;
		case 'submitted':
			action = 'A notice was sent. Check whether their window is responding.';
			break;
	}
	const message = `${pending.name} has Room posts waiting for at least 15 minutes (oldest #${pending.target}). ${action}`;
	if (displayed.get(pending.id) === message) return;
	show({
		type: 'error',
		slug: pending.slug,
		source,
		message,
		diagnosticHandled: true,
	});
	displayed.set(pending.id, message);
}

async function publish(
	pending: Episode,
	startedAt: string,
	recipient: string | undefined | null,
	save: () => Promise<void>,
) {
	const slug = pending.slug;
	const text = alertText(pending);
	if (!pending.body) {
		const retained = (await readRuntimeFaults({ limit: 200, member: slug })).entries.find(
			(fault) => fault.source === source && fault.text === text,
		);
		const fault =
			retained ??
			(await appendRuntimeFault({ level: 'warning', source, member: slug, text }, startedAt));
		pending.body = `Team Window wake alarm. Runtime fault ${fault.id}.\n${text}`;
		await save();
	}
	if (recipient === null && pending.recipient)
		throw new Error('Room wake fault routing is unavailable.');
	if (
		recipient &&
		recipient === pending.recipient &&
		recipient === (await readRoomWakeFaultRecipient())
	)
		await sendMessage(recipient, recipient, pending.body, {
			id: pending.id,
			replaySafe: true,
			system: { purpose: 'room-wake-fault', episode: pending.id },
		});
}
