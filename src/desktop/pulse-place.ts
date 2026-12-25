import { element } from './required-element.ts';

const TOOLS = ['board', 'diary', 'repos', 'schedules'];
const COVERED = [...TOOLS, 'split-work', 'terminals'];

export interface PulseCover {
	/** Every snapshot: who is selected, and whether the empty panel has nothing of its own to say. */
	update: (selected: string, emptyIsFree: boolean) => void;
	/** Back to what was open, when the operator had asked for Pulse. */
	escape: () => void;
	/** Give way to whatever is opened next. */
	leave: () => void;
}

/**
 * When Pulse is on screen: by itself while no session or tool is open, and over anything at the
 * press of its button. What it covers is inert, so Tab never reaches a panel nobody can see.
 */
export function pulseCover(panel: HTMLElement, changed: (shown: boolean) => void): PulseCover {
	const toggle = element('pulse-toggle');
	/** What the button asked for, until the operator opens something else. */
	let asked: boolean | undefined;
	let selected = '';
	let free = false;
	const toolOpen = (id: string): boolean => !element(id).hidden;
	const apply = (): void => {
		const shown = asked ?? (free && !TOOLS.some(toolOpen));
		if (shown !== Boolean(panel.hidden)) return;
		panel.hidden = !shown;
		toggle.setAttribute('aria-pressed', String(shown));
		for (const id of COVERED) element(id).inert = shown;
		changed(shown);
	};
	const leave = (): void => {
		asked = undefined;
		apply();
	};
	toggle.addEventListener('click', () => {
		asked = Boolean(panel.hidden);
		apply();
	});
	for (const id of TOOLS) {
		const button = element(`${id}-toggle`);
		// The button of a tool that lies open under Pulse means "show it", not "close it".
		button.addEventListener(
			'click',
			(event) => {
				if (panel.hidden) return;
				if (toolOpen(id)) event.stopImmediatePropagation();
				leave();
			},
			{ capture: true },
		);
		new MutationObserver(leave).observe(element(id), { attributeFilter: ['hidden'] });
	}
	// Jump asks for a card, and a Board that is open already doesn't change when it does.
	element('board').addEventListener('board-jump', leave);
	// Choosing a teammate means wanting to see them, also when they were selected already.
	element('roster').addEventListener('click', ({ target }) => {
		if (target instanceof Element && target.closest('[data-slug]')) leave();
	});
	return {
		update: (slug, emptyIsFree) => {
			if (slug !== selected) asked = undefined;
			selected = slug;
			free = emptyIsFree;
			apply();
		},
		escape: () => {
			if (!asked) return;
			asked = undefined;
			apply();
			// Without a session or tool to go back to, the picture is what the panel shows anyway.
			if (panel.hidden) toggle.focus();
		},
		leave,
	};
}
