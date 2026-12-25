import type { ActivityRange, ActivitySort, VisibleRow } from './team-activity-model.ts';
import type { ActivityFrame } from './team-activity-timeline.ts';
import type { TeamActivityRow } from './team-activity-types.ts';

import { dismissOnOutsideClick } from './dialog-dismiss.ts';
import { faultText, reportFault } from './fault-report.ts';
import { readableError } from './ipc-error.ts';
import { element } from './required-element.ts';
import { choices, moveByKey, toggleButton } from './team-activity-controls.ts';
import { activityTable, teammateDetail } from './team-activity-detail.ts';
import { markLabel, sameMark } from './team-activity-marks.ts';
import { ACTIVITY_RANGES, EIGHT_HOURS, timeText, visibleRows } from './team-activity-model.ts';
import { activityNode, markOf, timeline } from './team-activity-timeline.ts';
import { setupActivityTooltip } from './team-activity-tooltip.ts';

const REFRESH_MS = 15_000;
/** A week as a table is thousands of rows, and its times show no more than minutes. */
const TABLE_REFRESH_MS = 60_000;

/** Every teammate's states over the last hour, 8 hours, 24 hours or 7 days. It changes nothing. */
export function setupTeamActivity(): void {
	const opener = element('activity-toggle');
	const dialog = document.createElement('dialog');
	dialog.id = 'team-activity';
	dialog.setAttribute('aria-labelledby', 'team-activity-title');
	const heading = activityNode('h2', '', 'Team activity');
	heading.id = 'team-activity-title';
	const status = activityNode('p', 'activity-status');
	const error = activityNode('p', 'activity-error');
	error.setAttribute('role', 'alert');
	error.hidden = true;
	const closeButton = activityNode('button', '', 'Close');
	closeButton.type = 'button';
	const body = activityNode('div', 'activity-body');

	let rows: TeamActivityRow[] = [];
	let edge = 0;
	let range: ActivityRange = EIGHT_HOURS;
	let sort: ActivitySort = 'busy';
	let live = true;
	let table = false;
	let detail: string | undefined;
	/** The one row Tab reaches; the arrow keys move from there. */
	let currentRow: string | undefined;
	let timer: number | undefined;
	let reading = false;

	const rowOf = (slug: string | undefined): HTMLElement | undefined =>
		[...body.querySelectorAll<HTMLElement>('.activity-row[data-slug]')].find(
			(row) => row.dataset.slug === slug,
		);
	const setCurrentRow = (slug: string | undefined): void => {
		const row = rowOf(slug) ?? body.querySelector<HTMLElement>('.activity-row[data-slug]');
		const before = rowOf(currentRow);
		if (before) before.tabIndex = -1;
		currentRow = row?.dataset.slug;
		if (row) row.tabIndex = 0;
	};

	const drawTeam = (visible: VisibleRow[], frame: ActivityFrame): void => {
		// Drawn once empty: the stylesheet decides how wide a track is, and the marks need pixels.
		const empty = timeline([], frame, 0);
		body.replaceChildren(empty.head, empty.list);
		const width = empty.head.querySelector('.activity-axis')?.clientWidth ?? 0;
		const { list } = timeline(visible, frame, width);
		empty.list.replaceWith(list);
		setCurrentRow(currentRow);
	};
	const drawDetail = (row: VisibleRow, frame: ActivityFrame): void => {
		body.replaceChildren(teammateDetail({ ...row, spans: [] }, frame, 0, closeDetail));
		const width = body.querySelector('.activity-axis')?.clientWidth ?? 0;
		body.replaceChildren(teammateDetail(row, frame, width, closeDetail));
	};
	const draw = (): void => {
		if (!dialog.open || rows.length === 0) return;
		const frame = { range, from: edge - range.ms, to: edge, live };
		const visible = visibleRows(rows, frame.from, sort);
		const shown = visible.find(({ slug }) => slug === detail);
		const restoreFocus = rememberFocus();
		const { scrollTop } = body;
		if (shown) drawDetail(shown, frame);
		else if (table) body.replaceChildren(activityTable(visible, frame));
		else drawTeam(visible, frame);
		sortChoice.hidden = shown !== undefined;
		tableToggle.hidden = shown !== undefined;
		const who = shown?.name ?? `${rows.length} ${rows.length === 1 ? 'teammate' : 'teammates'}`;
		const end = timeText(edge, 'weekday');
		status.textContent = `${who} · ${live ? `Live, ends ${end}` : `Paused at ${end}`}`;
		body.scrollTop = scrollTop;
		restoreFocus();
		updateTooltip();
	};
	/** A redraw replaces every node, so whoever is on a mark is put back on that mark. */
	const rememberFocus = (): (() => void) => {
		const active = document.activeElement;
		if (!(active instanceof HTMLElement) || !body.contains(active)) return () => {};
		const was = markOf(active);
		const slug = active.closest<HTMLElement>('.activity-row')?.dataset.slug;
		const { className } = active;
		return () => {
			const scope = rowOf(slug) ?? body;
			let target: HTMLElement | undefined;
			if (was) {
				const nodes = [...scope.querySelectorAll<HTMLElement>('.activity-mark')];
				const mark = sameMark(
					nodes.map(markOf).filter((item) => item !== undefined),
					was,
				);
				target = nodes.find((node) => markOf(node) === mark);
			} else
				target = [scope, ...scope.querySelectorAll<HTMLElement>('button, h2')].find(
					(node) => node.className === className,
				);
			target?.focus({ preventScroll: true });
		};
	};

	const openDetail = (slug: string): void => {
		detail = slug;
		draw();
		body.scrollTop = 0;
		body.querySelector<HTMLElement>('.activity-detail-name')?.focus({ preventScroll: true });
	};
	const closeDetail = (): void => {
		const slug = detail;
		detail = undefined;
		draw();
		setCurrentRow(slug);
		rowOf(slug)?.querySelector<HTMLElement>('.activity-name')?.focus();
	};

	const load = async (): Promise<void> => {
		if (reading) return;
		reading = true;
		try {
			const next = await window.team.teamActivity();
			if (!live && rows.length > 0) return;
			rows = next;
			edge = Math.max(...next.map((row) => row.spans.at(-1)?.to ?? 0));
			error.hidden = true;
			if (rows.length === 0) status.textContent = 'No teammates yet';
			draw();
		} catch (cause: unknown) {
			const older = rows.length ? ' What is shown below was not refreshed.' : '';
			error.textContent = `${readableError(cause)}${older}`;
			error.hidden = false;
			reportFault({ level: 'error', source: 'team.activity', text: faultText(cause) });
		} finally {
			reading = false;
		}
	};
	const setLive = (on: boolean): void => {
		live = on;
		if (on) {
			void load();
			return;
		}
		// Nothing is still going on in a picture that has stopped.
		rows = rows.map((row) => ({
			...row,
			spans: row.spans.map((span) => {
				const closed = { ...span };
				delete closed.open;
				return closed;
			}),
		}));
		draw();
	};

	const sortChoice = choices<ActivitySort>(
		'Sort by',
		[
			{ name: 'Busy share', value: 'busy' },
			{ name: 'Name', value: 'name' },
		],
		sort,
		(value) => {
			sort = value;
			draw();
		},
	);
	const tableToggle = toggleButton('Table view', table, (on) => {
		table = on;
		draw();
	});
	const controls = activityNode('div', 'activity-controls');
	const end = activityNode('div', 'activity-controls-end');
	end.append(sortChoice, tableToggle);
	controls.append(
		choices(
			'Time range',
			ACTIVITY_RANGES.map((value) => ({ name: value.name, value })),
			range,
			(value) => {
				range = value;
				draw();
			},
		),
		toggleButton('Now', live, setLive),
		end,
	);
	const title = activityNode('div', 'room-header');
	title.append(heading, closeButton);
	const top = activityNode('div', 'activity-top');
	top.append(title, status, error, controls);
	dialog.append(top, body);
	document.body.append(dialog);
	const updateTooltip = setupActivityTooltip(dialog, (target) => {
		const mark = markOf(target);
		if (!mark) return undefined;
		const { text } = mark;
		return { title: markLabel(mark, range.date), ...(text === undefined ? {} : { text }) };
	});

	body.addEventListener('click', ({ target }) => {
		if (!(target instanceof Element) || !target.closest('.activity-name')) return;
		const slug = target.closest<HTMLElement>('.activity-row')?.dataset.slug;
		if (slug !== undefined) openDetail(slug);
	});
	body.addEventListener('keydown', (event) => {
		moveByKey(event, openDetail);
	});
	body.addEventListener('focusin', ({ target }) => {
		if (!(target instanceof Element)) return;
		const slug = target.closest<HTMLElement>('.activity-row')?.dataset.slug;
		if (slug !== undefined && slug !== currentRow) setCurrentRow(slug);
	});
	let width = 0;
	new ResizeObserver(() => {
		if (body.clientWidth === width) return;
		width = body.clientWidth;
		draw();
	}).observe(body);

	dismissOnOutsideClick(dialog);
	closeButton.addEventListener('click', () => {
		dialog.close();
	});
	dialog.addEventListener('close', () => {
		window.clearInterval(timer);
		detail = undefined;
		body.replaceChildren();
		opener.setAttribute('aria-pressed', 'false');
		opener.focus();
	});
	opener.addEventListener('click', () => {
		opener.setAttribute('aria-pressed', 'true');
		dialog.showModal();
		draw();
		if (live) void load();
		timer = window.setInterval(() => {
			const age = Date.now() - edge;
			if (table && detail === undefined && age < TABLE_REFRESH_MS) return;
			if (live) void load();
		}, REFRESH_MS);
	});
}
