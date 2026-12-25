import type { ActivityRange } from './team-activity-model.ts';
import type { TeamActivitySpan, TeamActivityState } from './team-activity-types.ts';

import { ACTIVITY_STATES, activityTotals, spanLabel } from './team-activity-model.ts';

/** One thing to draw: a span as it is, or `count` spans too narrow to see on their own. */
export interface ActivityMark extends TeamActivitySpan {
	/** Pixels from the left edge. */
	left: number;
	width: number;
	count: number;
}

const NARROW = 2;

/**
 * Spans narrower than 2 px share one mark per pixel column, in the state that fills most of that
 * column, and neighbouring columns in the same state are one mark. Without this a week of a busy
 * team is thousands of marks a fraction of a pixel wide. The detail view and the table keep the
 * exact spans.
 */
export function activityMarks(
	spans: TeamActivitySpan[],
	from: number,
	to: number,
	width: number,
): ActivityMark[] {
	const scale = width / (to - from);
	const marks: ActivityMark[] = [];
	let narrow: TeamActivitySpan[] = [];
	// A run of narrow spans takes whole pixels, and its neighbours give way: a brief "Needs you" would
	// otherwise be painted over by the wide mark that starts inside its pixel.
	const flush = (): void => {
		const columns = columnMarks(narrow, from, scale);
		const before = marks.at(-1);
		if (before && columns[0]) before.width = columns[0].left - before.left;
		marks.push(...columns);
		narrow = [];
	};
	for (const span of spans) {
		if ((span.to - span.from) * scale < NARROW) {
			narrow.push(span);
			continue;
		}
		flush();
		const before = marks.at(-1);
		const left = before ? before.left + before.width : (span.from - from) * scale;
		marks.push({ ...span, left, width: (span.to - from) * scale - left, count: 1 });
	}
	flush();
	return marks;
}

/** Marks for a run of narrow spans, which are in time order and leave no gap. */
function columnMarks(spans: TeamActivitySpan[], from: number, scale: number): ActivityMark[] {
	const column = (at: number): number => Math.floor((at - from) * scale);
	const first = spans[0];
	const last = spans.at(-1);
	if (!first || !last) return [];
	const marks: ActivityMark[] = [];
	let start = 0;
	let markStart = 0;
	for (let left = column(first.from); left <= column(last.to - 1); left++) {
		const edge = from + left / scale;
		const end = from + (left + 1) / scale;
		// The span that crosses into this column is counted here too, for its own part.
		while ((spans[start]?.to ?? end) <= edge) start++;
		const inside: TeamActivitySpan[] = [];
		for (let index = start; index < spans.length; index++) {
			const span = spans[index];
			if (!span || span.from >= end) break;
			inside.push(span);
		}
		const opening = inside[0];
		const closing = inside.at(-1);
		if (!opening || !closing) continue;
		const state = dominantState(inside, edge, end);
		const before = marks.at(-1);
		if (before?.state !== state) {
			markStart = start;
			marks.push({ state, from: opening.from, to: closing.to, left, width: 0, count: 0 });
		}
		const mark = marks.at(-1);
		if (!mark) continue;
		mark.width++;
		mark.to = closing.to;
		mark.count = start + inside.length - markStart;
		if (closing.open) mark.open = true;
		if (mark.count === 1 && opening.text !== undefined) mark.text = opening.text;
		else delete mark.text;
	}
	return marks;
}

function dominantState(spans: TeamActivitySpan[], from: number, to: number): TeamActivityState {
	const { byState } = activityTotals(
		spans.map((span) => ({
			...span,
			from: Math.max(span.from, from),
			to: Math.min(span.to, to),
		})),
	);
	return ACTIVITY_STATES.reduce((most, next) => (byState[next] > byState[most] ? next : most));
}

export function markLabel(mark: ActivityMark, date: ActivityRange['date']): string {
	const label = spanLabel(mark, date);
	if (mark.count === 1) return label;
	return `Mostly ${label.charAt(0).toLowerCase()}${label.slice(1)}, ${mark.count} short spans`;
}

/** Where a redraw puts the keyboard back: the same mark, or the one now drawn at its time. */
export function sameMark(marks: ActivityMark[], was: ActivityMark): ActivityMark | undefined {
	return (
		marks.find(({ from, state }) => from === was.from && state === was.state) ??
		marks.find(({ to }) => to > was.from)
	);
}
