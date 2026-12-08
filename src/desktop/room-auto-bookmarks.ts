import type { LocalEvent } from '../local-room.ts';
import type { OperatorIdentity } from '../operator-identity-model.ts';
import type { BookmarkRules, BookmarkTrigger, RoomBookmark } from './room-bookmarks-store.ts';
import type { TeamAgent } from './types.ts';

import { maskRoomCode } from '../room-address.ts';
import { isRoomReaction } from '../room-reaction-kind.ts';
import { readableError } from './ipc-error.ts';
import {
	automaticBookmarks,
	bookmarkTriggers,
	saveAutomaticBookmarks,
	setBookmarkRule,
} from './room-bookmarks-store.ts';
import { roomFileLinks } from './room-file-links.ts';
import { roomLinks } from './room-links.ts';
import { roomNameMatcher } from './room-names.ts';

export async function automaticMatches(
	events: LocalEvent[],
	rules: BookmarkRules,
	names: ReturnType<typeof roomNameMatcher>,
	find: (id: number) => Promise<LocalEvent | undefined>,
): Promise<Pick<RoomBookmark, 'at' | 'id'>[]> {
	const matching: Pick<RoomBookmark, 'at' | 'id'>[] = [];
	const parents = new Map<number, LocalEvent | undefined>(
		events.map((event) => [event.id, event]),
	);
	for (const event of events) {
		if (isRoomReaction(event)) continue;
		const after = (trigger: BookmarkTrigger): boolean => {
			const since = rules[trigger];
			return since !== null && event.id > since;
		};
		if (event.sender.kind === 'user') {
			if (after('sent')) matching.push({ id: event.id, at: event.at });
			continue;
		}
		const mentioned = (): boolean => {
			const web = roomLinks(event.text);
			const links = [...web, ...roomFileLinks(event.text, web)];
			return names(maskRoomCode(event.text)).some(
				({ kind, label, at }) =>
					kind === 'human' &&
					label.startsWith('@') &&
					!links.some((link) => at >= link.index && at < link.index + link.label.length),
			);
		};
		let match = after('mentions') && mentioned();
		if (!match && after('replies') && event.replyTo !== null) {
			if (!parents.has(event.replyTo)) parents.set(event.replyTo, await find(event.replyTo));
			const parent = parents.get(event.replyTo);
			match = parent?.sender.kind === 'user';
		}
		if (match) matching.push({ id: event.id, at: event.at });
	}
	return matching;
}

/** Watch the Room independently of transcript paging, with no writes to the read place. */
export function setupAutomaticBookmarks(
	changed: (list: RoomBookmark[]) => void,
	report: (message: string) => void,
) {
	const inputs = bookmarkTriggers.flatMap((rule) => {
		const input = document.getElementById(`room-bookmark-auto-${rule}`);
		if (!(input instanceof HTMLInputElement))
			throw new Error(`Missing bookmark setting ${rule}.`);
		return [{ rule, input }];
	});
	let team: { name: string | undefined } | undefined;
	let pending = false;
	let changing = false;
	let names = roomNameMatcher([]);
	const updateControls = (): void => {
		try {
			const rules = team ? automaticBookmarks(localStorage, team.name).startedAfter : null;
			for (const { rule, input } of inputs) {
				input.checked = rules !== null && rules[rule] !== null;
				input.disabled = rules === null || changing;
			}
		} catch {
			for (const { input } of inputs) {
				input.checked = false;
				input.disabled = true;
			}
		}
	};
	const save = async (rule: BookmarkTrigger, enabled: boolean): Promise<void> => {
		const selected = team;
		if (!selected || changing) return;
		changing = true;
		for (const { input } of inputs) input.disabled = true;
		try {
			const since = enabled
				? ((await window.team.roomBefore(Number.MAX_SAFE_INTEGER)).events.at(-1)?.id ?? 0)
				: null;
			if (team === selected) setBookmarkRule(localStorage, selected.name, rule, since);
		} catch (cause: unknown) {
			report(`Automatic bookmark setting was not saved. ${readableError(cause)}`);
		} finally {
			changing = false;
			updateControls();
		}
	};
	for (const { rule, input } of inputs)
		input.addEventListener('change', () => void save(rule, input.checked));

	return {
		selectTeam: (name: string | undefined): void => {
			if (team && team.name === name) return;
			team = { name };
			updateControls();
		},
		setNames: (
			agents: Pick<TeamAgent, 'name' | 'slug'>[],
			operator?: OperatorIdentity,
		): void => {
			names = roomNameMatcher(agents, operator);
		},
		poll: async (head: number, arrived: LocalEvent[]): Promise<void> => {
			const selected = team;
			if (!selected || pending || changing) return;
			pending = true;
			try {
				const current = automaticBookmarks(localStorage, selected.name);
				if (
					head <= current.through ||
					bookmarkTriggers.every((rule) => current.startedAfter[rule] === null)
				)
					return;
				const tail = arrived.filter((event) => event.id > current.through).slice(0, 20);
				const events =
					tail[0]?.id === current.through + 1
						? tail
						: (await window.team.roomRead(current.through)).events;
				const through = events.at(-1)?.id;
				if (through === undefined || through <= current.through) return;
				const entries = await automaticMatches(
					events,
					current.startedAfter,
					names,
					async (id) =>
						(await window.team.roomBefore(id + 1)).events.find(
							(event) => event.id === id,
						),
				);
				if (team !== selected) return;
				const saved = saveAutomaticBookmarks(
					localStorage,
					selected.name,
					current,
					through,
					entries,
				);
				if (saved && entries.length > 0) changed(saved);
			} catch (cause: unknown) {
				report(`Automatic bookmarks could not be updated. ${readableError(cause)}`);
			} finally {
				pending = false;
			}
		},
	};
}
