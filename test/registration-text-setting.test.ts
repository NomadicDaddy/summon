import { afterEach, expect, test } from 'bun:test';

import { setupRegistrationTextSetting } from '../src/desktop/registration-text-setting.ts';

class Control extends EventTarget {
	checked = false;
	disabled = false;
	hidden = false;
	textContent = '';
}

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(() => {
	if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
	else Reflect.deleteProperty(globalThis, 'window');
});

function setting(bridge: (name: string, enabled?: boolean) => Promise<boolean>) {
	const row = new Control();
	const checkbox = new Control();
	const status = new Control();
	const elements = new Map([
		['maint-registration-text-row', row],
		['maint-registration-text', checkbox],
		['maint-registration-text-status', status],
	]);
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: { team: { registrationTextDelegation: bridge } },
	});
	let action: Promise<void> | undefined;
	const load = setupRegistrationTextSetting(
		(id) => {
			const element = elements.get(id);
			if (!element) throw new Error(`Unexpected element ${id}`);
			return element as unknown as HTMLElement;
		},
		(work) => {
			action = work();
		},
	);
	return {
		load,
		row,
		checkbox,
		status,
		change: (checked: boolean): Promise<void> => {
			checkbox.checked = checked;
			checkbox.dispatchEvent(new Event('change'));
			if (!action) throw new Error('No setting action ran.');
			return action;
		},
	};
}

const outcome = (operation: Promise<void>): Promise<string> =>
	operation.then(
		() => 'resolved',
		(error: unknown) => String(error),
	);

test.each([false, true])(
	'failed setter reads persisted state (write completed: %s)',
	async (committed) => {
		let enabled = false;
		const ui = setting((_name, next) => {
			if (next === undefined) return Promise.resolve(enabled);
			if (committed) enabled = next;
			return Promise.reject(new Error('The write could not be confirmed.'));
		});
		await ui.load('steward', 'pm');
		expect(ui.checkbox.checked).toBe(false);
		expect(await outcome(ui.change(true))).toContain('The write could not be confirmed.');
		expect(ui.checkbox.checked).toBe(committed);
		expect(ui.checkbox.disabled).toBe(false);
		expect(ui.status.textContent).toBe(`Current setting is ${committed ? 'on' : 'off'}.`);
	},
);

test('failed setter and failed reread leave the setting unavailable until a trusted read', async () => {
	let unavailable = false;
	const ui = setting((_name, next) => {
		if (next !== undefined) unavailable = true;
		return unavailable
			? Promise.reject(new Error('Read or write failed.'))
			: Promise.resolve(false);
	});
	await ui.load('steward', 'pm');
	expect(await outcome(ui.change(true))).toContain('Read or write failed.');
	expect(ui.checkbox.disabled).toBe(true);
	expect(ui.status.textContent).toContain('Could not verify');
	unavailable = false;
	await ui.load('steward', 'pm');
	expect(ui.checkbox.disabled).toBe(false);
});

test('a late read leaves the next PM setting alone and successful writes show immediate status', async () => {
	const pending = Promise.withResolvers<boolean>();
	const ui = setting((name, next) =>
		name === 'steward' ? pending.promise : Promise.resolve(next ?? false),
	);
	const late = ui.load('steward', 'pm');
	await ui.load('other-pm', 'pm');
	pending.resolve(true);
	await late;
	expect(ui.checkbox.checked).toBe(false);
	await ui.change(true);
	expect(ui.checkbox.checked).toBe(true);
	expect(ui.status.textContent).toBe('Saved. This PM can edit without asking.');
	await ui.load('teammate', 'teammate');
	expect(ui.row.hidden).toBe(true);
	expect(ui.status.hidden).toBe(true);
});
