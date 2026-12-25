import type { ActivityMark } from './team-activity-marks.ts';
import type { ActivityRange, ActivityTotals, VisibleRow } from './team-activity-model.ts';
import type { TeamActivitySpan, TeamActivityState } from './team-activity-types.ts';

import { activityMarks, markLabel } from './team-activity-marks.ts';
import {
	ACTIVITY_STATES,
	axisTicks,
	rowLabel,
	STATE_NAMES,
	summaryText,
} from './team-activity-model.ts';

/** What one drawing of the view shows: the chosen range and its two edges. */
export interface ActivityFrame {
	range: ActivityRange;
	from: number;
	to: number;
	/** The right edge follows the clock, so it is marked as now. */
	live: boolean;
}

export function activityNode<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className: string,
	text = '',
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	return node;
}

export function swatch(state: TeamActivityState): HTMLElement {
	const node = activityNode('span', 'activity-swatch activity-fill');
	node.dataset.state = state;
	node.setAttribute('aria-hidden', 'true');
	return node;
}

export function legend(): HTMLElement {
	const list = activityNode('ul', 'activity-legend');
	list.setAttribute('aria-label', 'States');
	for (const state of ACTIVITY_STATES) {
		const item = document.createElement('li');
		item.append(swatch(state), STATE_NAMES[state]);
		list.append(item);
	}
	return list;
}

const percentAt = (at: number, { from, to }: ActivityFrame): number =>
	((at - from) / (to - from)) * 100;

/** Hidden from screen readers: every mark names its own times. */
export function axis(frame: ActivityFrame): HTMLElement {
	const node = activityNode('div', 'activity-axis');
	node.setAttribute('aria-hidden', 'true');
	for (const { at, label } of axisTicks(frame.range, frame.from, frame.to)) {
		const left = percentAt(at, frame);
		const tick = activityNode('span', 'activity-tick', left > 2 && left < 94 ? label : '');
		tick.style.left = `${left}%`;
		node.append(tick);
	}
	if (frame.live) node.append(activityNode('span', 'activity-now-label', 'now'));
	return node;
}

/** The lines that run down through every row, under the marks. */
function guides(frame: ActivityFrame): HTMLElement {
	const layer = activityNode('div', 'activity-row activity-guides');
	layer.setAttribute('aria-hidden', 'true');
	const lines = activityNode('div', 'activity-guide-lines');
	for (const { at } of axisTicks(frame.range, frame.from, frame.to)) {
		const line = activityNode('span', 'activity-guide');
		line.style.left = `${percentAt(at, frame)}%`;
		lines.append(line);
	}
	if (frame.live) lines.append(activityNode('span', 'activity-now-line'));
	layer.append(lines);
	return layer;
}

const drawn = new WeakMap<Element, ActivityMark>();

export function markOf(target: Element): ActivityMark | undefined {
	return drawn.get(target);
}

export function track(spans: TeamActivitySpan[], frame: ActivityFrame, width: number): HTMLElement {
	const node = activityNode('div', 'activity-track');
	const marks = activityMarks(spans, frame.from, frame.to, width).map((mark) => {
		const item = activityNode('span', 'activity-mark activity-fill');
		item.dataset.state = mark.state;
		item.style.left = `${mark.left}px`;
		item.style.width = `${mark.width}px`;
		item.tabIndex = -1;
		item.setAttribute('role', 'img');
		const label = markLabel(mark, frame.range.date);
		item.setAttribute('aria-label', mark.text === undefined ? label : `${label}: ${mark.text}`);
		drawn.set(item, mark);
		return item;
	});
	node.append(...marks);
	return node;
}

export function shareBar(totals: ActivityTotals): HTMLElement {
	const bar = activityNode('div', 'activity-share');
	bar.setAttribute('aria-hidden', 'true');
	for (const state of ACTIVITY_STATES) {
		if (totals.byState[state] === 0) continue;
		const part = activityNode('span', 'activity-fill');
		part.dataset.state = state;
		part.style.flexGrow = String(totals.byState[state]);
		bar.append(part);
	}
	return bar;
}

function teamRow(row: VisibleRow, frame: ActivityFrame, width: number): HTMLElement {
	const node = activityNode('div', 'activity-row');
	node.dataset.slug = row.slug;
	node.tabIndex = -1;
	node.setAttribute('role', 'group');
	node.setAttribute('aria-label', rowLabel(row.name, row.totals, frame.range));
	const name = activityNode('button', 'activity-name');
	name.type = 'button';
	// The row is the one Tab stop; Enter on it does what a click here does.
	name.tabIndex = -1;
	name.append(
		swatch(row.spans.at(-1)?.state ?? 'no-record'),
		activityNode('span', 'activity-name-text', row.name),
	);
	const summary = activityNode('div', 'activity-summary');
	summary.append(
		shareBar(row.totals),
		activityNode('span', 'activity-summary-text', summaryText(row.totals)),
	);
	node.append(name, track(row.spans, frame, width), summary);
	return node;
}

/**
 * One row per teammate under a shared time axis.
 * @param width The pixels a track is wide.
 */
export function timeline(
	rows: VisibleRow[],
	frame: ActivityFrame,
	width: number,
): { head: HTMLElement; list: HTMLElement } {
	const head = activityNode('div', 'activity-row activity-head');
	const middle = document.createElement('div');
	middle.append(axis(frame), legend());
	head.append(
		activityNode('span', 'activity-column', 'Teammate'),
		middle,
		activityNode('span', 'activity-column activity-column-end', 'Share of range'),
	);
	const list = activityNode('div', 'activity-rows');
	list.append(guides(frame), ...rows.map((row) => teamRow(row, frame, width)));
	return { head, list };
}
