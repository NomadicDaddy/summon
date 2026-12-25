export interface TooltipText {
	title: string;
	text?: string;
}

const GAP = 8;

/**
 * One tooltip for every mark in the dialog, on hover and on keyboard focus. It repeats what the
 * mark's own accessible name says, so it is hidden from screen readers.
 */
export function setupActivityTooltip(
	dialog: HTMLElement,
	textOf: (target: Element) => TooltipText | undefined,
): () => void {
	const tip = document.createElement('div');
	tip.className = 'activity-tooltip';
	tip.hidden = true;
	tip.setAttribute('aria-hidden', 'true');
	const title = document.createElement('strong');
	const detail = document.createElement('span');
	tip.append(title, detail);
	dialog.append(tip);
	let pointer: { x: number; y: number } | undefined;

	const show = (target: Element | null): void => {
		const text = target ? textOf(target) : undefined;
		tip.hidden = !text;
		if (!target || !text) return;
		title.textContent = text.title;
		detail.textContent = text.text ?? '';
		detail.hidden = text.text === undefined;
		const mark = target.getBoundingClientRect();
		const frame = dialog.getBoundingClientRect();
		const box = tip.getBoundingClientRect();
		const centre = mark.left + mark.width / 2 - box.width / 2;
		const left = Math.min(Math.max(centre, frame.left + GAP), frame.right - box.width - GAP);
		const above = mark.top - box.height - GAP;
		const top = above < frame.top + GAP ? mark.bottom + GAP : above;
		tip.style.left = `${left - frame.left - dialog.clientLeft}px`;
		tip.style.top = `${top - frame.top - dialog.clientTop}px`;
	};
	const focused = (): Element | null => {
		const { activeElement } = document;
		return activeElement?.matches(':focus-visible') ? activeElement : null;
	};
	/** The mark under the pointer wins; without one, the mark that has the keyboard. */
	const update = (): void => {
		const under = pointer ? document.elementFromPoint(pointer.x, pointer.y) : null;
		show(under && textOf(under) ? under : focused());
	};
	dialog.addEventListener('pointermove', ({ clientX, clientY }) => {
		pointer = { x: clientX, y: clientY };
		update();
	});
	dialog.addEventListener('pointerleave', () => {
		pointer = undefined;
		update();
	});
	dialog.addEventListener('focusin', () => {
		pointer = undefined;
		update();
	});
	dialog.addEventListener('scroll', update, true);
	return update;
}
