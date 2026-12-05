import type { TeamSnapshot } from './types.ts';

import { type TeammateMenuAction, teammateMenuActions } from './teammate-menu-actions.ts';

export function setupTeammateMenu(
	roster: HTMLElement,
	snapshot: () => TeamSnapshot,
	run: (id: TeammateMenuAction['id'], slug: string) => void,
) {
	const menu = document.createElement('div');
	menu.className = 'teammate-menu';
	menu.id = 'teammate-menu';
	menu.popover = 'manual';
	menu.setAttribute('role', 'menu');
	document.body.append(menu);
	let target = '';
	let point = { x: 0, y: 0 };
	let rendered = '';

	const row = (slug: string) =>
		roster.querySelector<HTMLButtonElement>(`button.member[data-slug="${CSS.escape(slug)}"]`);
	const options = () => [...menu.querySelectorAll('button')];
	const items = () => {
		const state = snapshot();
		const agent = state.agents.find((member) => member.slug === target);
		return (
			agent && {
				name: agent.name,
				actions: teammateMenuActions(
					agent,
					state.selected === target,
					state.notificationPause,
				),
			}
		);
	};
	const close = (restore: boolean): void => {
		if (!target) return;
		const opener = row(target);
		target = '';
		rendered = '';
		menu.hidePopover();
		if (restore && opener && !opener.hidden) opener.focus({ preventScroll: true });
	};
	const place = (): void => {
		const gap = 4;
		menu.style.left = `${String(Math.max(gap, Math.min(point.x, innerWidth - menu.offsetWidth - gap)))}px`;
		menu.style.top = `${String(Math.max(gap, Math.min(point.y, innerHeight - menu.offsetHeight - gap)))}px`;
	};
	const refresh = (): void => {
		if (!target) return;
		const content = items();
		const opener = row(target);
		if (!content || !opener || opener.hidden) {
			close(true);
			return;
		}
		// A routine roster refresh must not replace a button between pointerdown and click.
		const view = JSON.stringify(content);
		if (view === rendered) return;
		rendered = view;
		const previous = options();
		const active = previous.findIndex((button) => button === document.activeElement);
		const focusedAction = previous[active]?.dataset.action;
		menu.setAttribute('aria-label', `Actions for ${content.name}`);
		menu.replaceChildren(
			...content.actions.flatMap((item) => {
				const button = document.createElement('button');
				button.type = 'button';
				button.tabIndex = -1;
				button.dataset.action = item.id;
				button.setAttribute(
					'role',
					item.checked === undefined ? 'menuitem' : 'menuitemcheckbox',
				);
				if (item.checked !== undefined)
					button.setAttribute('aria-checked', String(item.checked));
				button.setAttribute('aria-disabled', String(item.disabled ?? false));
				const mark = document.createElement('span');
				mark.setAttribute('aria-hidden', 'true');
				if (item.checked) mark.textContent = '✓';
				button.append(mark, item.label);
				if (item.title) {
					button.title = item.title;
					button.setAttribute('aria-description', item.title);
				}
				button.addEventListener('click', () => {
					const live = items()?.actions.find(({ id }) => item.id === id);
					if (!live || live.disabled) return;
					const slug = target;
					close(true);
					run(item.id, slug);
				});
				if (item.id !== 'stop') return [button];
				button.classList.add('danger');
				const separator = document.createElement('div');
				separator.setAttribute('role', 'separator');
				return [separator, button];
			}),
		);
		if (active >= 0) {
			const next = options();
			(next.find((button) => button.dataset.action === focusedAction) ?? next[0])?.focus();
		}
		place();
	};
	const open = (event: Event, x: number, y: number): void => {
		const trigger =
			event.target instanceof Element &&
			event.target.closest<HTMLButtonElement>('button.member');
		if (!trigger || !trigger.dataset.slug) return;
		event.preventDefault();
		close(false);
		target = trigger.dataset.slug;
		point = { x, y };
		menu.showPopover();
		refresh();
		options()[0]?.focus();
	};
	roster.addEventListener('contextmenu', (event) => open(event, event.clientX, event.clientY));
	roster.addEventListener('keydown', (event) => {
		if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
		if (!(event.target instanceof HTMLElement)) return;
		const bounds = event.target.getBoundingClientRect();
		open(event, bounds.left, bounds.bottom);
	});
	menu.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' || event.key === 'Tab') {
			close(true);
			if (event.key === 'Escape') event.preventDefault();
			return;
		}
		const buttons = options();
		const active = buttons.findIndex((button) => button === document.activeElement);
		let next: number;
		switch (event.key) {
			case 'Home':
				next = 0;
				break;
			case 'End':
				next = buttons.length - 1;
				break;
			case 'ArrowDown':
				next = (active + 1) % buttons.length;
				break;
			case 'ArrowUp':
				next = (active - 1 + buttons.length) % buttons.length;
				break;
			default:
				return;
		}
		event.preventDefault();
		buttons[next]?.focus();
	});
	document.addEventListener('pointerdown', (event) => {
		if (!(event.target instanceof Node) || !menu.contains(event.target)) close(false);
	});
	window.addEventListener('resize', () => close(true));
	return {
		refresh,
		reset: (slug: string) => {
			if (target === slug) close(true);
		},
	};
}
