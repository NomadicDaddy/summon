import type { TeamAgent, TeamSnapshot } from '../../src/desktop/types.ts';

import { setupTeammateMenu } from '../../src/desktop/teammate-menu.ts';

export function checkTeammateMenu(): number {
	const alpha: TeamAgent = {
		slug: 'alpha',
		name: 'Alpha',
		provider: 'codex',
		cwd: '.',
		status: 'running',
		ownedSession: true,
	};
	const beta: TeamAgent = { ...alpha, slug: 'beta', name: 'Beta' };
	let state: TeamSnapshot = { agents: [alpha, beta], selected: alpha.slug };
	const roster = document.createElement('div');
	const row = document.createElement('button');
	row.className = 'member';
	row.dataset.slug = beta.slug;
	roster.append(row);
	document.body.append(roster);
	const calls: string[] = [];
	const menu = setupTeammateMenu(
		roster,
		() => state,
		(id, slug) => calls.push(`${id}:${slug}`),
	);
	const item = (id: string) =>
		document.querySelector<HTMLButtonElement>(`#teammate-menu [data-action="${id}"]`);
	const pointer = () =>
		row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
	const key = (node: Element, key: string, shiftKey = false) =>
		node.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));
	let count = 0;
	const assert = (okay: boolean, label: string) => {
		if (!okay) throw new Error(label);
		count++;
	};
	assert(!pointer(), 'right-click replaces the default context menu');
	const popup = document.getElementById('teammate-menu');
	assert(
		popup?.getAttribute('aria-label') === 'Actions for Beta',
		'menu is named for its target',
	);
	assert(document.activeElement === item('hibernate'), 'opening focuses Hibernate');
	assert(
		item('stop')?.classList.contains('danger') === true &&
			item('stop')?.previousElementSibling?.getAttribute('role') === 'separator',
		'Stop Session follows a separator and carries the danger style',
	);
	assert(item('pause')?.getAttribute('aria-disabled') === 'true', 'unselected hold is disabled');
	item('pause')?.click();
	assert(calls.length === 0, 'disabled hold does not invoke any action');
	item('hibernate')?.click();
	assert(calls[0] === 'hibernate:beta' && state.selected === alpha.slug, 'action targets Beta');
	assert(document.activeElement === row, 'activation returns focus to the Beta row');
	key(row, 'F10', true);
	assert(document.activeElement === item('hibernate'), 'Shift+F10 opens the menu');
	key(item('hibernate') ?? row, 'End');
	assert(document.activeElement === item('stop'), 'End focuses Stop Session');
	key(item('stop') ?? row, 'ArrowUp');
	assert(document.activeElement === item('delegate'), 'ArrowUp skips the separator');
	state = { ...state, agents: [alpha, { ...beta, canManageHeadDown: true }] };
	menu.refresh();
	assert(
		item('delegate')?.getAttribute('aria-checked') === 'true',
		'permission refresh updates state',
	);
	key(item('delegate') ?? row, 'Escape');
	assert(
		document.activeElement === row && !popup?.matches(':popover-open'),
		'Escape returns focus',
	);
	pointer();
	menu.reset(beta.slug);
	assert(!popup?.matches(':popover-open'), 'a new launch dismisses the old menu');
	pointer();
	state = { ...state, agents: [alpha] };
	menu.refresh();
	assert(!popup?.matches(':popover-open'), 'removing the target dismisses the menu');
	popup?.remove();
	roster.remove();
	return count;
}
