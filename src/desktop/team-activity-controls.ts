import { activityNode } from './team-activity-timeline.ts';

/** A row of buttons of which one is pressed. */
export function choices<T>(
	label: string,
	options: readonly { name: string; value: T }[],
	chosen: T,
	choose: (value: T) => void,
): HTMLElement {
	const group = activityNode('div', 'activity-choices');
	group.setAttribute('role', 'group');
	group.setAttribute('aria-label', label);
	const buttons = options.map(({ name, value }) => {
		const button = activityNode('button', '', name);
		button.type = 'button';
		button.setAttribute('aria-pressed', String(value === chosen));
		button.addEventListener('click', () => {
			for (const other of buttons)
				other.setAttribute('aria-pressed', String(other === button));
			choose(value);
		});
		return button;
	});
	group.append(...buttons);
	return group;
}

export function toggleButton(
	name: string,
	pressed: boolean,
	change: (pressed: boolean) => void,
): HTMLButtonElement {
	const button = activityNode('button', 'activity-toggle', name);
	button.type = 'button';
	button.setAttribute('aria-pressed', String(pressed));
	button.addEventListener('click', () => {
		const next = button.getAttribute('aria-pressed') !== 'true';
		button.setAttribute('aria-pressed', String(next));
		change(next);
	});
	return button;
}

/** Up and Down change the row, Left and Right the mark within it, Enter opens the teammate. */
export function moveByKey(event: KeyboardEvent, open: (slug: string) => void): void {
	if (event.ctrlKey || event.altKey || event.metaKey || !(event.target instanceof HTMLElement))
		return;
	const { target } = event;
	const row = target.closest<HTMLElement>('.activity-row');
	const bar = target.closest('.activity-track') ?? row?.querySelector('.activity-track');
	const step = { ArrowDown: 1, ArrowRight: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
	if (event.key === 'Enter' && row?.dataset.slug !== undefined) {
		event.preventDefault();
		open(row.dataset.slug);
		return;
	}
	if (step === undefined) return;
	const across = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
	const scope = across ? bar : row?.parentElement;
	if (!scope) return;
	event.preventDefault();
	const items = [
		...scope.querySelectorAll<HTMLElement>(
			across ? '.activity-mark' : '.activity-row[data-slug]',
		),
	];
	const at = items.indexOf(across ? target : (row ?? target));
	// From the row itself, Right enters at the oldest mark and Left at the newest.
	const next = at < 0 ? items.at(step > 0 ? 0 : -1) : items[at + step];
	next?.focus();
}
