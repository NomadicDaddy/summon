import { element } from './required-element.ts';

const TOOLS = ['board', 'diary', 'repos', 'schedules'];
const COVERED = [
	...TOOLS,
	'agent-quick-replies',
	'head-down-bar',
	'split-work',
	'terminals',
	'toolbar',
];

/** Ctrl+P and nothing else (Phillip #119079). */
const isPulseShortcut = (event: KeyboardEvent): boolean =>
	event.code === 'KeyP' && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;

export interface PulseCover {
	/** Every snapshot, once the roster is drawn: who is selected, and whether anyone is registered. */
	update: (selected: string, hasTeammates: boolean) => void;
	/** Back to what was open, when the operator had asked for Pulse. */
	escape: () => void;
	/** Give way to whatever is opened next. */
	leave: () => void;
}

/**
 * When Pulse is on screen: by itself while no teammate is selected and no tool is open, and over
 * anything at the press of its button or Ctrl+P. What it covers is inert, so Tab never reaches a panel nobody
 * can see. It shows the whole team, so meanwhile no roster row is marked as the current one.
 */
export function pulseCover(panel: HTMLElement, changed: (shown: boolean) => void): PulseCover {
	const toggle = element('pulse-toggle');
	/** What the button asked for, until the operator opens something else. */
	let asked: boolean | undefined;
	let selected = '';
	let free = false;
	const toolOpen = (id: string): boolean => !element(id).hidden;
	const markRows = (): void => {
		for (const row of element('roster').querySelectorAll<HTMLElement>('.member'))
			row.setAttribute(
				'aria-current',
				String(Boolean(panel.hidden) && row.dataset['slug'] === selected),
			);
	};
	const apply = (): void => {
		const shown = asked ?? (free && !TOOLS.some(toolOpen));
		if (shown !== Boolean(panel.hidden)) return;
		panel.hidden = !shown;
		toggle.setAttribute('aria-pressed', String(shown));
		for (const id of COVERED) element(id).inert = shown;
		markRows();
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
	/** Where the keyboard was when Ctrl+P covered it. */
	let origin: HTMLElement | undefined;
	document.addEventListener(
		'keydown',
		(event) => {
			if (!isPulseShortcut(event)) return;
			// Taken before a terminal sees it, and also while a dialog is open, as Ctrl+1 to Ctrl+9 are.
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.repeat || document.querySelector('dialog[open]')) return;
			const active = document.activeElement;
			toggle.click();
			if (panel.hidden) {
				const inPulse = active === toggle || panel.contains(active);
				if (inPulse && origin?.isConnected) origin.focus();
				origin = undefined;
			} else if (active instanceof HTMLElement && active.closest('[inert]')) {
				// From the button Escape works, and a message being typed elsewhere keeps the keyboard.
				origin = active;
				toggle.focus();
			}
		},
		true,
	);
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
		// The Board writes its hidden attribute on every snapshot, changed or not.
		let open = toolOpen(id);
		new MutationObserver(() => {
			if (open === toolOpen(id)) return;
			open = !open;
			leave();
		}).observe(element(id), { attributeFilter: ['hidden'] });
	}
	// Jump asks for a card, and a Board that is open already doesn't change when it does.
	element('board').addEventListener('board-jump', leave);
	// Choosing a teammate means wanting to see them, also when they were selected already.
	element('roster').addEventListener('click', ({ target }) => {
		if (target instanceof Element && target.closest('[data-slug]')) leave();
	});
	return {
		update: (slug, hasTeammates) => {
			if (slug !== selected) asked = undefined;
			selected = slug;
			free = !slug && hasTeammates;
			apply();
			markRows();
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
