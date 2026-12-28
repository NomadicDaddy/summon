import type { PulseTone } from './pulse-data.ts';
import type { TeamActivityRow } from './team-activity-types.ts';

import { spanText } from './schedule-view-text.ts';

const MINUTE = 60_000;
/** The states Team activity records under the same name. */
const TIMED: readonly PulseTone[] = ['busy', 'needs-you', 'ready', 'resting'];

export interface PulseSince {
	/** Forget everything, before the history is read again. */
	clear: () => void;
	/** Where each state that still holds began, except Ready. */
	learn: (rows: readonly TeamActivityRow[]) => void;
	/** "42 min" or "3 h", or nothing in the first minute and while nobody knows. */
	lasted: (slug: string, tone: PulseTone, now: number) => string | undefined;
}

/**
 * How long each teammate has been in the present state. The history is read once, when Pulse opens;
 * after that the changes are seen in the snapshots the window takes anyway.
 */
export function pulseSince(): PulseSince {
	const seen = new Map<string, { tone: PulseTone; since?: number }>();
	return {
		clear: () => {
			seen.clear();
		},
		learn: (rows) => {
			for (const { slug, spans } of rows) {
				const state = seen.get(slug);
				// A turn makes a ready teammate Busy without a line in the history, so there "ready" may have
				// begun long before the word did. A change already seen is surer than the history, too.
				if (!state || state.tone === 'ready' || state.since !== undefined) continue;
				if (spans.at(-1)?.state !== state.tone) continue;
				// A new task starts a new span, and the state goes on.
				const before = spans.findLastIndex((span) => span.state !== state.tone);
				const first = spans[before + 1];
				if (first) state.since = first.from;
			}
		},
		lasted: (slug, tone, now) => {
			let state = seen.get(slug);
			if (state?.tone !== tone) {
				state = state ? { tone, since: now } : { tone };
				seen.set(slug, state);
			}
			const { since } = state;
			if (since === undefined || !TIMED.includes(tone) || now - since < MINUTE) return;
			return spanText(now - since);
		},
	};
}
