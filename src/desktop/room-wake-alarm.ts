import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { Team } from './team.ts';
import type { TeamAgent, TeamEvent } from './types.ts';

import { readActivity } from '../agent-activity.ts';
import { automaticNoticeSuppression } from '../automatic-notice.ts';
import { communicationState } from '../communication-state.ts';
import { cachedLocalEvents, type LocalEvent } from '../local-room.ts';
import { atomicWrite, optionalText } from '../mail-files.ts';
import { sendMessage } from '../mailbox.ts';
import { addressableText } from '../room-address.ts';
import { mentionedGroups } from '../room-groups.ts';
import { explicitNames, roomWorkAddresses } from '../room-wake.ts';
import { appendRuntimeFault, readRuntimeFaults } from '../runtime-faults.ts';
import { readRoomWakeFaultRecipient } from '../team-settings.ts';
import { teamWindowRuntime } from '../team-startup.ts';
import { latestWakeDecision } from '../wake-decision.ts';
import { coveringRoomWakeOutcome } from '../wake-delivery-store.ts';
import { activeWakeReadBoundary, wakeRoomReadThrough } from '../wake-read-boundary.ts';
import { observeIdleHeadDown } from './idle-head-down.ts';
import { wakeTurn, type WakeTurn } from './room-wake-turn.ts';

const ageMs = 15 * 60_000;
const source = 'room-wake-alarm';
const replySource = 'room-wake-reply';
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
		turn: z.enum(['known', 'unknown', 'usage-limit']).optional(),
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

function unaddressedOperatorPost(event: LocalEvent, roster: readonly string[]) {
	return (
		event.sender.kind === 'user' &&
		event.sender.id === 'operator' &&
		event.replyTo === null &&
		!Object.keys(event.groups ?? {}).length &&
		!mentionedGroups(addressableText(event.text)).length &&
		!explicitNames({ text: addressableText(event.text) }, roster).length
	);
}

function replyTargets(events: readonly LocalEvent[], slug: string): Set<number> {
	return new Set(
		events.flatMap((event) =>
			event.source === 'local' &&
			event.sender.kind === 'agent' &&
			event.sender.id === slug &&
			event.replyTo !== null &&
			event.id > event.replyTo
				? [event.replyTo]
				: [],
		),
	);
}

function roomTargets(
	events: readonly LocalEvent[],
	agent: TeamAgent,
	roster: readonly string[],
	pm: string | undefined,
	after: number,
) {
	const own = new Set(
		events
			.filter((event) => event.sender.kind === 'agent' && event.sender.id === agent.slug)
			.map(({ id }) => id),
	);
	return events.filter(
		(event) =>
			event.id > after &&
			event.source === 'local' &&
			!own.has(event.id) &&
			(roomWorkAddresses(event, agent.slug, own) ||
				(agent.slug === pm && unaddressedOperatorPost(event, roster))),
	);
}

async function inspect(
	session: NonNullable<ReturnType<Team['sessions']['get']>>,
	agent: TeamAgent,
	roster: readonly string[],
	pm: string | undefined,
	events: readonly LocalEvent[],
	now: number,
	pause: 'head-down' | 'rest' | undefined,
	turn: WakeTurn,
) {
	const slug = agent.slug;
	const nonce = session.launch.nonce;
	const committed = await wakeRoomReadThrough(slug);
	const targets = roomTargets(events, agent, roster, pm, committed).filter(
		(event) => now - Date.parse(event.at) >= ageMs,
	);
	const replies = replyTargets(events, slug);
	const answered = targets.filter((event) => replies.has(event.id));
	const oldest = targets.find((event) => !replies.has(event.id));
	if (!oldest) return { answered, overdue: undefined };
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
		answered,
		overdue: {
			target: oldest.id,
			condition,
			freshSubmission: delivery?.state === 'provider-submitted' && now - delivery.at < ageMs,
			detail: `${agent.name} has addressed Room work at #${oldest.id}, waiting at least 15 minutes. Committed through #${committed}. ${evidence}. Sampled alarm pause: ${pause ?? 'none'}. ${turn === 'known' ? '' : `Turn state: ${turn}. `}Latest receiver decision: ${check}.`,
		},
	};
}

/** Window-owned inspection and durable escalation. It never supplies input to a seat. */
export function createRoomWakeAlarm(team: Team, show: (event: TeamEvent) => void) {
	const path = teamWindowRuntime('room-wake-alarm.json');
	let lastScan = 0;
	const displayed = new Map<string, string>();
	const replyRecorded = new Map<string, Set<number>>();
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
		const agents = inventory?.[0] ?? [];
		const roster = agents.map(({ slug }) => slug);
		const managers = agents.filter(({ memberType }) => memberType === 'pm');
		const pm =
			managers.find(({ slug }) => slug === 'steward')?.slug ??
			(managers.length === 1 ? managers[0]?.slug : undefined);
		for (const agent of agents) {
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
				session.stopRequested ||
				agent.observationUnavailable
			)
				continue;
			const pause = await automaticNoticeSuppression(slug);
			if (pause !== undefined && pause !== 'head-down' && pause !== 'rest') continue;
			const turn = await wakeTurn(agent, session.launch, {
				paused: pause !== undefined,
				reportsIdle: activity.state === 'idle',
				now,
				quietMs: ageMs,
			});
			if (!turn) continue;
			const observed =
				inventory &&
				(await inspect(session, agent, roster, pm, inventory[1], now, pause, turn).catch(
					() => undefined,
				));
			if (!observed || (!observed.answered.length && !observed.overdue)) continue;
			if (
				closing() ||
				team.sessions.get(slug) !== session ||
				(await readActivity(slug))?.updatedAt !== activity.updatedAt ||
				(await automaticNoticeSuppression(slug)) !== pause
			)
				continue;
			const [latestEvents, committed] = await Promise.all([
				cachedLocalEvents().catch(() => undefined),
				wakeRoomReadThrough(slug),
			]);
			if (!latestEvents) continue;
			const replies = replyTargets(latestEvents, slug);
			const { answered, overdue } = observed;
			const verified = answered.filter(({ id }) => id > committed && replies.has(id));
			if (verified.length) {
				const recorded = replyRecorded.get(slug) ?? new Set<number>();
				replyRecorded.set(slug, recorded);
				for (const id of recorded) if (id <= committed) recorded.delete(id);
				for (const { id } of verified)
					if (active.get(slug)?.target === id) active.delete(slug);
				const pending = verified.filter(({ id }) => !recorded.has(id));
				if (pending.length)
					await recordReplies(agent, pending, recorded, team.startedAt).catch(
						() => undefined,
					);
			}
			if (!overdue || overdue.target <= committed || replies.has(overdue.target)) continue;
			let pending = active.get(slug);
			const { target, condition, detail, freshSubmission } = overdue;
			const diagnosis: Pick<Episode, 'target' | 'condition' | 'detail' | 'turn'> = {
				target,
				turn,
				detail,
				condition: pause ?? condition,
			};
			if (pending?.target === target) {
				if (
					pending.condition === diagnosis.condition &&
					(pending.turn ?? 'known') === turn
				) {
					display(pending, show, displayed);
					continue;
				}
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
		for (const slug of replyRecorded.keys()) if (!running.has(slug)) replyRecorded.delete(slug);
		for (const pending of outbox.values()) {
			if (closing() || (await communicationState()).paused) break;
			try {
				if (!pending.body) {
					if (!inventory) continue;
					const agent = agents.find(({ slug }) => slug === pending.slug);
					const events = await cachedLocalEvents().catch(() => undefined);
					if (!events) continue;
					const committed = await wakeRoomReadThrough(pending.slug);
					if (
						!agent ||
						pending.target <= committed ||
						!roomTargets(events, agent, roster, pm, pending.target - 1).some(
							({ id }) => id === pending.target,
						) ||
						replyTargets(events, pending.slug).has(pending.target)
					) {
						outbox.delete(pending.id);
						if (active.get(pending.slug)?.id === pending.id)
							active.delete(pending.slug);
						continue;
					}
				}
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

async function recordReplies(
	agent: TeamAgent,
	replied: readonly LocalEvent[],
	recorded: Set<number>,
	startedAt: string,
): Promise<void> {
	const { entries } = await readRuntimeFaults({ limit: Infinity, member: agent.slug });
	for (const { id } of replied) {
		const observation = ` replied to Room #${id}. Checkpoint coverage is still uncommitted.`;
		if (
			!entries.some(
				(fault) => fault.source === replySource && fault.text.endsWith(observation),
			)
		) {
			await appendRuntimeFault(
				{
					level: 'warning',
					source: replySource,
					member: agent.slug,
					text: agent.name + observation,
				},
				startedAt,
			);
		}
		recorded.add(id);
	}
}

const alertText = (pending: Episode) => `${pending.detail} Episode ${pending.id}.`;

function display(
	pending: Episode,
	show: (event: TeamEvent) => void,
	displayed: Map<string, string>,
) {
	let action = 'A notice may not have reached them. Check whether their window is responding.';
	switch (pending.condition) {
		case 'head-down':
			action =
				"Their notices are held while they're head-down. Check whether they can return to Normal.";
			break;
		case 'rest':
			action = 'Their notices are held while they rest. Check whether they need waking.';
			break;
		case 'checkpoint':
			action = "They've started reading the Room but haven't finished. Check their pane.";
			break;
		case 'submitted':
			action = 'A notice was sent. Check whether their window is responding.';
			break;
	}
	if (pending.turn === 'usage-limit')
		action = "They've reached their usage limit, so they can't answer until it resets.";
	else if (pending.turn === 'unknown')
		action += " Summon can't tell whether they're still working.";
	const message = `Room post #${pending.target} has been waiting for ${pending.name} for at least 15 minutes. ${action}`;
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
