import type { TeamAgent } from '../../src/desktop/types.ts';

import { memberRow } from '../../src/desktop/member-identity.ts';
import { element } from '../../src/desktop/required-element.ts';

/*
 * The real sidebar with twelve teammates and with one: what fits, and what scrolls to be reached.
 * Every second teammate has no task.
 */
const sidebar = element('sidebar');
const roster = element('roster');

function draw(count: number): void {
	roster.replaceChildren(
		...Array.from({ length: count }, (_, index) =>
			memberRow(
				{
					activity: index % 2 === 0 ? 'busy' : 'idle',
					cwd: 'D:/work',
					name: `Teammate ${String(index + 1)}`,
					provider: 'claude',
					slug: `teammate-${String(index + 1)}`,
					status: 'running',
					workingOn: index % 2 === 0 ? 'Checking the build' : '',
				} satisfies TeamAgent,
				'',
			),
		),
	);
}

/** Whether the row's task stands on the line of its state, after it, inside the row. */
function taskBesideState(row: Element): boolean {
	const task = row.querySelector('.working-on')?.getBoundingClientRect();
	const state = task && row.querySelector('.member-heading + small')?.getBoundingClientRect();
	if (!state) return false;
	return (
		Math.abs(task.bottom - state.bottom) < 1 &&
		task.left >= state.right &&
		task.right <= row.getBoundingClientRect().right
	);
}

/** Whether the element can be brought into the sidebar's own view, as focus does by itself. */
function reached(target: Element): boolean {
	target.scrollIntoView({ block: 'nearest' });
	const box = target.getBoundingClientRect();
	const view = sidebar.getBoundingClientRect();
	return box.top >= view.top - 0.5 && box.bottom <= view.bottom + 0.5;
}

function measure(count: number): Record<string, boolean> {
	draw(count);
	sidebar.scrollTop = 0;
	const parts = [...sidebar.children].filter((part) => part.getClientRects().length > 0);
	const boxes = parts.map((part) => part.getBoundingClientRect());
	const rows = [...roster.children].slice(0, 2).map((row) => row.getBoundingClientRect());
	const list = roster.getBoundingClientRect();
	return {
		apart: boxes.every((box, index) => box.top >= (boxes[index - 1]?.bottom ?? 0) - 0.5),
		beside: [...roster.children].every((row, index) => index % 2 === 1 || taskBesideState(row)),
		level: rows.every((row) => row.height === rows[0]?.height),
		rows: rows.every((row) => row.top >= list.top && row.bottom <= list.bottom + 0.5),
		scrolls: sidebar.scrollHeight > sidebar.clientHeight,
		wide: sidebar.scrollWidth > sidebar.clientWidth,
		reached: [...roster.children, ...sidebar.querySelectorAll('button, footer')].every(reached),
		page: document.documentElement.scrollTop === 0 && document.body.scrollTop === 0,
	};
}

document.title = `SIDEBAR_LOW ${JSON.stringify({ many: measure(12), one: measure(1) })}`;
