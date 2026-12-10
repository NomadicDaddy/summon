// Builds the fabricated team's store documents as data (plan r9 section 2). Nothing here writes,
// reads a store or calls an identity-checked writer. The board and schedule documents pass
// Summon's own exported validators, and each agent record passes the store's record check, so a
// bad fixture stops before engine-setup writes a byte.
import { randomUUID } from 'node:crypto';

import type { BoardDocument, BoardItem } from '../../src/board-model.ts';
import type { LocalEvent } from '../../src/local-room.ts';
import type { AgentRecord } from '../../src/store.ts';
import type { Sessions, StoreSpec } from './script.ts';

import { boardDocumentSchema } from '../../src/board-model.ts';
import { decodeScheduleState, encodeScheduleState } from '../../src/schedule-store.ts';
import { isAgentRecord } from '../../src/store-validation.ts';
import { isProvider, newRecord, sessionIdPattern, slugFor } from '../../src/store.ts';

export interface StoreFiles {
	/** Paths relative to the store root, each with its exact contents. */
	files: { path: string; text: string }[];
	seats: string[];
	events: { id: number; sender: LocalEvent['sender'] }[];
}

type BoardSnapshotItem = Omit<BoardItem, 'comments'>;
const OPERATOR: LocalEvent['sender'] = { kind: 'user', id: 'operator' };

/**
 * The two sender forms a fixture may use (5Q-8): a declared fictional seat, or the one operator.
 * Anything else, including a name registered in a real team, is refused.
 */
export function senderFor(
	from: string,
	seats: ReadonlySet<string>,
	registered: ReadonlySet<string>,
): LocalEvent['sender'] {
	if (from === 'operator') return OPERATOR;
	const slug = from.toLowerCase();
	if (registered.has(slug)) throw new Error(`"${from}" is a registered teammate's name.`);
	if (!seats.has(slug)) throw new Error(`"${from}" is not a declared fictional seat.`);
	return { kind: 'agent', id: slug };
}

function agentRecord(
	seat: StoreSpec['seats'][number],
	cwd: string,
	now: number,
	sessions: Sessions,
): AgentRecord {
	const record: AgentRecord = {
		...newRecord(seat.name, cwd, seat.provider),
		expertise: seat.expertise,
		// Hibernated by default, so Team.start refuses the seat before any spawn: a mention, a rest
		// wake or a recovery can never start a provider (spec 1, Phillip #91563). A stand-in script
		// starts each seat for real, with the stand-in as its only provider (stand-in plan r4).
		hibernation: {
			active: sessions === 'hibernated',
			revision: randomUUID(),
			changedAt: now,
		},
	};
	if (seat.domain !== undefined) record.domain = seat.domain;
	if (!isAgentRecord(record, isProvider, sessionIdPattern))
		throw new Error(`Seat "${seat.name}" does not make a valid agent record.`);
	return record;
}

function roomEvents(
	spec: StoreSpec,
	seats: ReadonlySet<string>,
	registered: ReadonlySet<string>,
	now: number,
): LocalEvent[] {
	return spec.room.map((post, index) => {
		const id = index + 1;
		if (post.replyTo !== null && post.replyTo >= id)
			throw new Error(`room post ${String(id)} replies to a later post.`);
		const previous = spec.room[index - 1];
		if (previous && post.minutesAgo > previous.minutesAgo)
			throw new Error(`room post ${String(id)} is older than the post before it.`);
		return {
			id,
			at: new Date(now - post.minutesAgo * 60_000).toISOString(),
			sender: senderFor(post.from, seats, registered),
			text: post.text,
			replyTo: post.replyTo,
			source: 'local',
		};
	});
}

function board(spec: StoreSpec, seats: ReadonlySet<string>, now: number): BoardDocument {
	const at = new Date(now).toISOString();
	const snapshots: BoardSnapshotItem[] = spec.board.map((card) => {
		const owner = card.owner.toLowerCase();
		if (!seats.has(owner)) throw new Error(`Card "${card.title}" has no declared owner.`);
		return {
			id: randomUUID(),
			title: card.title,
			project: card.project,
			owner,
			partner: '',
			description: card.description,
			state: card.state,
			blockedOn: null,
			evidence: [],
			archived: false,
			createdAt: at,
			updatedAt: at,
			revision: 1,
		};
	});
	const items: BoardItem[] = snapshots.map((snapshot) => ({ ...snapshot, comments: [] }));
	const history = snapshots.map((after) => ({
		at,
		actor: { kind: 'operator' as const, id: 'operator' },
		itemId: after.id,
		before: null,
		after,
	}));
	return boardDocumentSchema.parse({ version: 1, revision: items.length, items, history });
}

function schedules(spec: StoreSpec, seats: ReadonlySet<string>, now: number): string {
	const items = spec.schedules.map((entry) => {
		const owner = entry.owner.toLowerCase();
		if (!seats.has(owner)) throw new Error(`Schedule "${entry.title}" has no declared owner.`);
		// Disabled, so the window never dispatches it; hibernation would refuse it anyway.
		return {
			owner,
			title: entry.title,
			everyMinutes: entry.everyMinutes,
			prompt: entry.prompt,
			id: randomUUID(),
			enabled: false,
			nextDueAt: now + entry.everyMinutes * 60_000,
		};
	});
	const text = encodeScheduleState({ version: 2, schedules: items, prompts: {}, runs: [] });
	decodeScheduleState(text);
	return text;
}

/** Every document the fabricated store needs, validated, with nothing written. */
export function buildStoreFiles(
	spec: StoreSpec,
	cwd: string,
	registered: ReadonlySet<string>,
	now = Date.now(),
	sessions: Sessions = 'hibernated',
): StoreFiles {
	const slugs = spec.seats.map((seat) => slugFor(seat.name));
	const seats = new Set(slugs);
	if (seats.size !== slugs.length) throw new Error('Seat names must be unique.');
	for (const slug of slugs)
		if (registered.has(slug)) throw new Error(`"${slug}" is a registered teammate's name.`);
	const events = roomEvents(spec, seats, registered, now);
	const json = (value: unknown): string => `${JSON.stringify(value, null, '\t')}\n`;
	const files = [
		...spec.seats.map((seat, index) => ({
			path: `${slugs[index] ?? ''}.json`,
			text: json(agentRecord(seat, cwd, now, sessions)),
		})),
		{ path: 'room/events.json', text: JSON.stringify(events) },
		{ path: 'board/state.json', text: json(board(spec, seats, now)) },
		{ path: 'schedules/state.json', text: schedules(spec, seats, now) },
		// Checkpoint delivery: the session host passes no development-channel flag and prints no
		// channel notice into a seat's pane (claude-delivery.ts).
		...(sessions === 'stand-in'
			? [
					{
						path: 'settings/claude-delivery.json',
						text: JSON.stringify({ version: 1, mode: 'checkpoint' }),
					},
				]
			: []),
	];
	return {
		files,
		seats: [...slugs].sort((left, right) => left.localeCompare(right)),
		events: events.map(({ id, sender }) => ({ id, sender })),
	};
}
