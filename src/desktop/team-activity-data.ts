import type { ActivityLine } from '../activity-history.ts';
import type {
	TeamActivityRow,
	TeamActivitySpan,
	TeamActivityState,
} from './team-activity-types.ts';

import { readActivityHistory } from '../activity-history.ts';
import { readActivityNotes } from '../activity-notes.ts';
import { ACTIVITY_RETENTION_MS } from '../activity-retention.ts';
import { memberLabel } from '../member-role.ts';
import { listAgentSlugs, loadAgent } from '../store.ts';
import { readableError } from './ipc-error.ts';

const states: Record<ActivityLine['state'], TeamActivityState> = {
	ready: 'ready',
	busy: 'busy',
	'needs-user': 'needs-you',
	resting: 'resting',
	offline: 'offline',
	unknown: 'no-record',
};

function spansOf(lines: ActivityLine[], from: number, now: number): TeamActivitySpan[] {
	const spans: TeamActivitySpan[] = [{ state: 'no-record', from, to: now }];
	for (const line of lines) {
		const at = Math.min(Math.max(Date.parse(line.at), from), now);
		const last = spans.at(-1);
		if (last) last.to = at;
		// A state that ended before the range, or was replaced at once, leaves nothing to draw.
		if (last && last.from === last.to) spans.pop();
		const state = states[line.state];
		const before = spans.at(-1);
		if (before?.state === state && before.text === line.text) before.to = now;
		else
			spans.push({
				state,
				from: at,
				to: now,
				...(line.text === undefined ? {} : { text: line.text }),
			});
	}
	const open = spans.at(-1);
	if (open) open.open = true;
	return spans;
}

/** Every teammate's states over the last `rangeMs`, at most the 7 days that are kept. */
export async function teamActivity(rangeMs: number, now = Date.now()): Promise<TeamActivityRow[]> {
	const from = now - Math.min(rangeMs, ACTIVITY_RETENTION_MS);
	return Promise.all(
		(await listAgentSlugs()).map(async (slug): Promise<TeamActivityRow> => {
			try {
				const record = await loadAgent(slug);
				const name = record ? memberLabel(record) : slug;
				const lines = await readActivityHistory(slug, now);
				// Unreadable notes must not take the history away with them.
				const notes = await readActivityNotes(slug, now).catch(() => []);
				return {
					slug,
					name,
					spans: spansOf(lines, from, now),
					notes: notes.filter(({ at }) => at >= from),
				};
			} catch (error: unknown) {
				const problem = readableError(error);
				return { slug, name: slug, problem, spans: spansOf([], from, now), notes: [] };
			}
		}),
	);
}
