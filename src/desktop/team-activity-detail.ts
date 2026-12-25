import type { VisibleRow } from './team-activity-model.ts';
import type { ActivityFrame } from './team-activity-timeline.ts';
import type { TeamActivitySpan } from './team-activity-types.ts';

import {
	ACTIVITY_STATES,
	durationText,
	percentText,
	rangePhrase,
	STATE_NAMES,
	timeText,
} from './team-activity-model.ts';
import { activityNode, axis, legend, shareBar, swatch, track } from './team-activity-timeline.ts';

const count = (total: number): string => (total === 1 ? '1 span' : `${total} spans`);

function endText(span: TeamActivitySpan, frame: ActivityFrame, date = frame.range.date): string {
	return span.open ? 'now' : timeText(span.to, date);
}

function shareList({ totals }: VisibleRow): HTMLElement {
	const list = activityNode('ul', 'activity-shares');
	for (const state of ACTIVITY_STATES) {
		const length = totals.byState[state];
		if (length === 0) continue;
		const item = document.createElement('li');
		item.append(swatch(state), `${STATE_NAMES[state]} ${durationText(length)}`);
		// The percentages are of the recorded time, which No record is not part of.
		if (state !== 'no-record')
			item.append(
				activityNode('span', 'activity-quiet', percentText(length, totals.recorded)),
			);
		list.append(item);
	}
	return list;
}

function spanItem(span: TeamActivitySpan, frame: ActivityFrame): HTMLElement {
	const item = document.createElement('li');
	const times = `${timeText(span.from, frame.range.date)} to ${endText(span, frame)}`;
	item.append(
		swatch(span.state),
		activityNode('span', 'activity-span-state', STATE_NAMES[span.state]),
		activityNode('span', 'activity-span-times', times),
		activityNode('span', 'activity-span-length', durationText(span.to - span.from)),
		activityNode('span', 'activity-span-text', span.text ?? ''),
	);
	return item;
}

/** One teammate: the same bar, larger, and every exact span in words. */
export function teammateDetail(
	row: VisibleRow,
	frame: ActivityFrame,
	width: number,
	back: () => void,
): HTMLElement {
	const node = activityNode('div', 'activity-detail');
	const button = activityNode('button', 'activity-back', 'Back to team');
	button.type = 'button';
	button.addEventListener('click', back);
	const heading = activityNode('h2', 'activity-detail-name', row.name);
	heading.tabIndex = -1;
	const last = row.spans.at(-1);
	const title = activityNode('div', 'activity-detail-title');
	title.append(heading);
	if (last && frame.live)
		title.append(
			activityNode('span', 'activity-quiet', `now ${STATE_NAMES[last.state].toLowerCase()}`),
		);
	title.append(shareList(row));
	const bar = activityNode('div', 'activity-detail-bar');
	bar.append(axis(frame), track(row.spans, frame, width));
	const spans = activityNode('ul', 'activity-spans');
	spans.append(...row.spans.toReversed().map((span) => spanItem(span, frame)));
	node.append(
		button,
		title,
		bar,
		shareBar(row.totals),
		legend(),
		activityNode(
			'h3',
			'activity-detail-list',
			`Activity, newest first, ${count(row.spans.length)}`,
		),
		spans,
	);
	return node;
}

const COLUMNS = ['Teammate', 'State', 'Start', 'End', 'Duration', 'Working on'];

/** Every exact span as a real table, in the rows' own order. */
export function activityTable(rows: VisibleRow[], frame: ActivityFrame): HTMLElement {
	const table = activityNode('table', 'activity-table');
	const date = frame.range.date === 'day' ? 'day' : 'weekday';
	const total = rows.reduce((sum, row) => sum + row.spans.length, 0);
	const caption = document.createElement('caption');
	caption.textContent = `Activity spans, ${rangePhrase(frame.range)}. ${total} ${total === 1 ? 'row' : 'rows'}.`;
	const head = document.createElement('thead');
	const names = document.createElement('tr');
	for (const column of COLUMNS) {
		const cell = activityNode('th', '', column);
		cell.scope = 'col';
		names.append(cell);
	}
	head.append(names);
	const body = document.createElement('tbody');
	for (const row of rows)
		for (const span of row.spans) {
			const line = document.createElement('tr');
			const name = activityNode('th', '', row.name);
			name.scope = 'row';
			const state = document.createElement('td');
			state.append(swatch(span.state), STATE_NAMES[span.state]);
			line.append(
				name,
				state,
				activityNode('td', '', timeText(span.from, date)),
				activityNode('td', '', endText(span, frame, date)),
				activityNode('td', '', durationText(span.to - span.from)),
				activityNode('td', '', span.text ?? ''),
			);
			body.append(line);
		}
	table.append(caption, head, body);
	return table;
}
