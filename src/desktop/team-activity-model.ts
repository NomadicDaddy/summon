import type { ActivityNote } from '../activity-notes.ts';
import type {
	TeamActivityRow,
	TeamActivitySpan,
	TeamActivityState,
} from './team-activity-types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** In the order the legend and the share bar show them. */
export const ACTIVITY_STATES: readonly TeamActivityState[] = [
	'busy',
	'ready',
	'resting',
	'needs-you',
	'offline',
	'no-record',
];

export const STATE_NAMES: Record<TeamActivityState, string> = {
	busy: 'Busy',
	ready: 'Ready',
	resting: 'Resting',
	'needs-you': 'Needs you',
	offline: 'Offline',
	'no-record': 'No record',
};

export interface ActivityRange {
	name: string;
	ms: number;
	/** Minutes between the marks on the time axis. */
	tick: number;
	/** How much of the date a time needs to be unmistakable in this range. */
	date: 'day' | 'none' | 'weekday';
}

export const EIGHT_HOURS: ActivityRange = { name: '8 hours', ms: 8 * HOUR, tick: 60, date: 'none' };

export const ACTIVITY_RANGES: readonly ActivityRange[] = [
	{ name: 'Last hour', ms: HOUR, tick: 10, date: 'none' },
	EIGHT_HOURS,
	{ name: '24 hours', ms: DAY, tick: 180, date: 'weekday' },
	{ name: '7 days', ms: 7 * DAY, tick: 1440, date: 'day' },
];

export type ActivitySort = 'busy' | 'name';

/** "last 8 hours", as the row names and the table's caption say it. */
export function rangePhrase(range: ActivityRange): string {
	return range.ms === HOUR ? 'last hour' : `last ${range.name}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const two = (value: number): string => String(value).padStart(2, '0');

/** Local time. Built by hand: a week of a busy team formats thousands of these per redraw. */
export function timeText(at: number, date: ActivityRange['date']): string {
	const local = new Date(at);
	const time = `${two(local.getHours())}:${two(local.getMinutes())}`;
	if (date === 'none') return time;
	if (date === 'weekday') return `${WEEKDAYS[local.getDay()]} ${time}`;
	return `${MONTHS[local.getMonth()]} ${local.getDate()}, ${time}`;
}

export function durationText(ms: number): string {
	const minutes = Math.floor(ms / MINUTE);
	if (minutes < 1) return '<1m';
	const hours = Math.floor(minutes / 60);
	if (hours === 0) return `${minutes}m`;
	return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

export function percentText(part: number, whole: number): string {
	if (part === 0 || whole === 0) return '0%';
	const percent = Math.round((part / whole) * 100);
	return percent === 0 ? '<1%' : `${percent}%`;
}

/** "Busy, 07:47 to 08:09, 22m", then what it was about. */
export function spanLabel(span: TeamActivitySpan, date: ActivityRange['date']): string {
	const end = span.open ? 'now' : timeText(span.to, date);
	return `${STATE_NAMES[span.state]}, ${timeText(span.from, date)} to ${end}, ${durationText(span.to - span.from)}`;
}

export interface ActivityTotals {
	byState: Record<TeamActivityState, number>;
	/** The part of the range somebody recorded; the percentages are of this. */
	recorded: number;
	/** False when so little is missing that no reader would see it. */
	partial: boolean;
}

export function activityTotals(spans: TeamActivitySpan[]): ActivityTotals {
	const byState: ActivityTotals['byState'] = {
		busy: 0,
		ready: 0,
		resting: 0,
		'needs-you': 0,
		offline: 0,
		'no-record': 0,
	};
	let recorded = 0;
	for (const span of spans) {
		const length = span.to - span.from;
		byState[span.state] += length;
		if (span.state !== 'no-record') recorded += length;
	}
	return { byState, recorded, partial: byState['no-record'] >= MINUTE };
}

function busyShare({ byState, recorded }: ActivityTotals): number {
	return recorded === 0 ? 0 : byState.busy / recorded;
}

/** "Busy 5h 46m · 72%", or "Busy 4h 26m · 72% of 6h 10m recorded" where some of it is missing. */
export function summaryText(totals: ActivityTotals): string {
	const { byState, recorded, partial } = totals;
	if (recorded === 0) return 'No record';
	const busy = byState.busy === 0 ? '0m' : durationText(byState.busy);
	const share = `Busy ${busy} · ${percentText(byState.busy, recorded)}`;
	return partial ? `${share} of ${durationText(recorded)} recorded` : share;
}

/** "Bram: busy 72%, ready 27%, needs you 2%, last 8 hours" */
export function rowLabel(name: string, totals: ActivityTotals, range: ActivityRange): string {
	const { byState, recorded, partial } = totals;
	const phrase = rangePhrase(range);
	if (recorded === 0) return `${name}: no record, ${phrase}`;
	const shares = ACTIVITY_STATES.filter(
		(state) => state !== 'no-record' && byState[state] > 0,
	).map(
		(state) => `${STATE_NAMES[state].toLowerCase()} ${percentText(byState[state], recorded)}`,
	);
	const of = partial ? ` of ${durationText(recorded)} recorded` : '';
	return `${name}: ${shares.join(', ')}${of}, ${phrase}`;
}

/** The part of the kept spans that a shorter range shows. */
export function clipSpans(spans: TeamActivitySpan[], from: number): TeamActivitySpan[] {
	const first = spans.findIndex((span) => span.to > from);
	if (first < 0) return [];
	return spans
		.slice(first)
		.map((span, index) => (index === 0 && span.from < from ? { ...span, from } : span));
}

export interface VisibleRow extends TeamActivityRow {
	totals: ActivityTotals;
}

/** The spans and the operator's changes in one order, oldest first. */
export function inTimeOrder({
	spans,
	notes,
}: Pick<TeamActivityRow, 'notes' | 'spans'>): (ActivityNote | TeamActivitySpan)[] {
	const start = (entry: ActivityNote | TeamActivitySpan): number =>
		'at' in entry ? entry.at : entry.from;
	return [...spans, ...notes].sort((a, b) => start(a) - start(b));
}

export function visibleRows(
	rows: TeamActivityRow[],
	from: number,
	sort: ActivitySort,
): VisibleRow[] {
	const visible = rows.map((row) => {
		const { problem } = row;
		const clipped = clipSpans(row.spans, from);
		// An unreadable history says why wherever a span shows its text.
		const spans =
			problem === undefined ? clipped : clipped.map((span) => ({ ...span, text: problem }));
		const notes = row.notes.filter(({ at }) => at >= from);
		return { ...row, spans, notes, totals: activityTotals(spans) };
	});
	return visible.sort(
		(a, b) =>
			(sort === 'busy' ? busyShare(b.totals) - busyShare(a.totals) : 0) ||
			a.name.localeCompare(b.name),
	);
}

export interface ActivityTick {
	at: number;
	label: string;
}

/** Marks on round local times, so a clock change moves them with the clock. */
export function axisTicks(range: ActivityRange, from: number, to: number): ActivityTick[] {
	const at = new Date(from);
	const { tick } = range;
	if (tick >= 1440) at.setHours(0, 0, 0, 0);
	else if (tick >= 60)
		at.setHours(Math.floor(at.getHours() / (tick / 60)) * (tick / 60), 0, 0, 0);
	else at.setMinutes(Math.floor(at.getMinutes() / tick) * tick, 0, 0);
	const ticks: ActivityTick[] = [];
	while (at.getTime() <= to) {
		const time = at.getTime();
		const label =
			tick >= 1440 ? `${WEEKDAYS[at.getDay()]} ${at.getDate()}` : timeText(time, 'none');
		if (time >= from) ticks.push({ at: time, label });
		if (tick >= 1440) at.setDate(at.getDate() + 1);
		else at.setMinutes(at.getMinutes() + tick);
	}
	return ticks;
}
