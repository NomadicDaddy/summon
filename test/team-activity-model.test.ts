import { expect, test } from 'bun:test';

import type { TeamActivitySpan, TeamActivityState } from '../src/desktop/team-activity-types.ts';

import { activityMarks, markLabel, sameMark } from '../src/desktop/team-activity-marks.ts';
import {
	ACTIVITY_RANGES,
	activityTotals,
	axisTicks,
	clipSpans,
	durationText,
	EIGHT_HOURS,
	inTimeOrder,
	percentText,
	rowLabel,
	spanLabel,
	summaryText,
	timeText,
	visibleRows,
} from '../src/desktop/team-activity-model.ts';

const minute = 60_000;
const hour = 60 * minute;
const start = new Date(2026, 11, 18, 6, 29).getTime();

/** Spans one after another, each a state and its length in minutes. */
function spans(...parts: [TeamActivityState, number, string?][]): TeamActivitySpan[] {
	let at = start;
	return parts.map(([state, minutes, text]) => {
		const from = at;
		at += minutes * minute;
		return { state, from, to: at, ...(text === undefined ? {} : { text }) };
	});
}

test('durations, shares and times read the same in every range', () => {
	expect([30_000, 22 * minute, 2 * hour, 346 * minute].map(durationText)).toEqual([
		'<1m',
		'22m',
		'2h',
		'5h 46m',
	]);
	expect([percentText(0, 10), percentText(1, 1000), percentText(2, 3)]).toEqual([
		'0%',
		'<1%',
		'67%',
	]);
	expect((['none', 'weekday', 'day'] as const).map((date) => timeText(start, date))).toEqual([
		'06:29',
		'Fri 06:29',
		'Dec 18, 06:29',
	]);
	const [span] = spans(['busy', 22]);
	if (!span) throw new Error('Missing fixture span');
	expect(spanLabel(span, 'none')).toBe('Busy, 06:29 to 06:51, 22m');
	expect(spanLabel({ ...span, open: true }, 'none')).toBe('Busy, 06:29 to now, 22m');
});

test('the percentages are of the recorded time, and say so when some of it is missing', () => {
	const whole = activityTotals(spans(['busy', 346], ['ready', 134]));
	expect(summaryText(whole)).toBe('Busy 5h 46m · 72%');
	expect(rowLabel('Bram', whole, EIGHT_HOURS)).toBe('Bram: busy 72%, ready 28%, last 8 hours');
	const part = activityTotals(spans(['no-record', 110], ['busy', 266], ['ready', 104]));
	expect(summaryText(part)).toBe('Busy 4h 26m · 72% of 6h 10m recorded');
	expect(rowLabel('Bram', part, EIGHT_HOURS)).toBe(
		'Bram: busy 72%, ready 28% of 6h 10m recorded, last 8 hours',
	);
	const none = activityTotals(spans(['no-record', 480]));
	expect(summaryText(none)).toBe('No record');
	expect(rowLabel('Bram', none, EIGHT_HOURS)).toBe('Bram: no record, last 8 hours');
});

test('a shorter range cuts the span at its left edge and keeps its text', () => {
	const all = spans(['ready', 60], ['busy', 60, 'Writing'], ['ready', 60]);
	const from = start + 90 * minute;
	expect(clipSpans(all, from)).toEqual([
		{ state: 'busy', from, to: start + 2 * hour, text: 'Writing' },
		{ state: 'ready', from: start + 2 * hour, to: start + 3 * hour },
	]);
	expect(clipSpans(all, start + 3 * hour)).toEqual([]);
});

test('rows sort by busy share, then name, or by name alone', () => {
	const rows = [
		{ slug: 'c', name: 'Cleo', spans: spans(['busy', 10], ['ready', 10]), notes: [] },
		{ slug: 'b', name: 'Bram', spans: spans(['busy', 10], ['ready', 10]), notes: [] },
		{ slug: 'd', name: 'Dov', spans: spans(['no-record', 15], ['busy', 5]), notes: [] },
	];
	const names = (sort: 'busy' | 'name'): string[] =>
		visibleRows(rows, start, sort).map(({ name }) => name);
	expect(names('busy')).toEqual(['Dov', 'Bram', 'Cleo']);
	expect(names('name')).toEqual(['Bram', 'Cleo', 'Dov']);
});

test('a change keeps its place between the spans, and one before the range is left out', () => {
	const early = { at: start + 10 * minute, text: 'You set effort to low' };
	const late = { at: start + 90 * minute, text: 'You set effort to high' };
	const row = {
		slug: 'c',
		name: 'Cleo',
		spans: spans(['ready', 60], ['busy', 60]),
		notes: [early, late],
	};
	expect(inTimeOrder(row).map((entry) => ('at' in entry ? entry.text : entry.state))).toEqual([
		'ready',
		early.text,
		'busy',
		late.text,
	]);
	expect(visibleRows([row], start + hour, 'name')[0]?.notes).toEqual([late]);
});

test('wide spans are drawn exactly and narrow ones share one mark per pixel column', () => {
	const list = spans(
		['busy', 100, 'Writing'],
		['ready', 0.4],
		['busy', 0.2],
		['ready', 0.7],
		['resting', 1.7],
		['busy', 97],
	);
	// One pixel is one minute.
	const marks = activityMarks(list, start, start + 200 * minute, 200);
	expect(marks.map(({ state, left, width, count }) => [state, left, width, count])).toEqual([
		['busy', 0, 100, 1],
		['ready', 100, 1, 3],
		['resting', 101, 2, 2],
		['busy', 103, 97, 1],
	]);
	expect(marks[0]?.text).toBe('Writing');
	expect(marks[1] && markLabel(marks[1], 'none')).toBe(
		'Mostly ready, 08:09 to 08:10, 1m, 3 short spans',
	);
});

test('a week of a busy team never draws more marks than there are pixels', () => {
	const parts = Array.from({ length: 5000 }, (_, index): [TeamActivityState, number] => [
		index % 2 ? 'busy' : 'ready',
		index % 7 === 0 ? 5 : 1.6,
	]);
	const list = spans(...parts);
	const to = list.at(-1)?.to ?? 0;
	const marks = activityMarks(list, start, to, 900);
	expect(marks.length).toBeLessThanOrEqual(900);
	expect(marks.at(-1)?.to).toBe(to);
	for (const [index, mark] of marks.entries()) {
		const before = marks[index - 1];
		expect(mark.left).toBeCloseTo(before ? before.left + before.width : 0, 6);
	}
	for (const mark of marks) {
		expect(mark.count).toBeGreaterThan(0);
		expect(mark.width).toBeGreaterThanOrEqual(1);
		// A redraw of the same picture puts the keyboard back on the very same mark.
		expect(sameMark(marks, mark)).toBe(mark);
	}
});

test('a lone span too narrow to see still gets one pixel, with its own text', () => {
	const list = spans(['busy', 100], ['needs-you', 0.1, 'Your answer'], ['busy', 99.9]);
	const [, mark] = activityMarks(list, start, start + 200 * minute, 200);
	expect(mark).toMatchObject({ state: 'needs-you', width: 1, count: 1, text: 'Your answer' });
});

test('no neighbour covers a lone narrow span, wherever in its pixel it falls', () => {
	for (let step = 0; step < 100; step++) {
		const before = 100 + step / 100;
		const list = spans(['busy', before], ['needs-you', 0.2], ['busy', 199.8 - before]);
		const marks = activityMarks(list, start, start + 200 * minute, 200);
		const at = marks.findIndex(({ state }) => state === 'needs-you');
		const mark = marks[at];
		if (!mark) throw new Error(`Missing mark at ${before}`);
		expect(mark.width).toBeGreaterThanOrEqual(1);
		expect((marks[at + 1]?.left ?? 0) - mark.left).toBeCloseTo(mark.width, 6);
		expect((marks[at - 1]?.left ?? 0) + (marks[at - 1]?.width ?? 0)).toBeCloseTo(mark.left, 6);
	}
});

test('a mark that is gone after a redraw gives way to the one at its time', () => {
	const marks = activityMarks(
		spans(['busy', 50], ['ready', 50]),
		start,
		start + 100 * minute,
		100,
	);
	const was = { state: 'resting', from: start + 60 * minute, to: start + 61 * minute } as const;
	expect(sameMark(marks, { ...was, left: 60, width: 1, count: 1 })?.state).toBe('ready');
});

test('the axis marks round local times inside the range', () => {
	const labels = ACTIVITY_RANGES.map((range) =>
		axisTicks(range, start, start + range.ms).map(({ label }) => label),
	);
	expect(labels[0]).toEqual(['06:30', '06:40', '06:50', '07:00', '07:10', '07:20']);
	expect(labels[1]?.slice(0, 2)).toEqual(['07:00', '08:00']);
	expect(labels[1]).toHaveLength(8);
	expect(labels[2]?.slice(0, 3)).toEqual(['09:00', '12:00', '15:00']);
	expect(labels[3]).toHaveLength(7);
	expect(labels[3]?.[0]).toBe('Sat 19');
});
