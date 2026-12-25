import { afterEach, expect, test } from 'bun:test';

import { maintenanceBusy } from '../src/desktop/maintenance-busy.ts';
import { setupTeamSettings } from '../src/desktop/maintenance-controls.ts';

const runtime = globalThis as { window?: unknown; Option?: unknown };
const originalWindow = runtime.window;
const originalOption = runtime.Option;
afterEach(() => {
	runtime.window = originalWindow;
	runtime.Option = originalOption;
});

class Control extends EventTarget {
	checked = false;
	disabled = false;
	hidden = false;
	textContent = '';
	value = '';
	options: FixtureOption[] = [];
	replaceChildren(...options: FixtureOption[]): void {
		this.options = options;
	}
}

class FixtureOption {
	disabled = false;
	readonly text: string;
	readonly value: string;
	constructor(text: string, value: string) {
		this.text = text;
		this.value = value;
	}
}

const settings = {
	autoHeadDown: true,
	autoHold: true,
	claudeDelivery: 'checkpoint',
	holdSeconds: 30,
	pulseMotion: 'system',
	roomWakeFaultRecipient: 'alpha',
	wakeOnMention: true,
};

function setup(
	read: () => Promise<typeof settings>,
	save: (patch: Partial<typeof settings>) => Promise<unknown> = () =>
		Promise.reject(new Error('Save refused')),
) {
	const boxes = [new Control(), new Control(), new Control(), new Control()] as const;
	const countdown = new Control();
	const faultRecipient = new Control();
	const pulseMotion = new Control();
	const values = new Control();
	const status = new Control();
	const elements = new Map([
		['maint-wake-mentions', boxes[0]],
		['maint-claude-live', boxes[1]],
		['maint-auto-hold', boxes[2]],
		['maint-auto-head-down', boxes[3]],
		['maint-hold-seconds', countdown],
		['maint-room-wake-recipient', faultRecipient],
		['maint-pulse-motion', pulseMotion],
		['maint-team-values', values],
		['maint-team-load-status', status],
	]);
	const saves: unknown[] = [];
	runtime.Option = FixtureOption;
	runtime.window = {
		team: {
			settings: read,
			saveSettings: (patch: Partial<typeof settings>) => {
				saves.push(patch);
				return save(patch);
			},
		},
	};
	let saving = Promise.resolve();
	const team = setupTeamSettings(
		(id) => {
			const element = elements.get(id);
			if (!element) throw new Error(`Unexpected element ${id}`);
			return element as unknown as HTMLElement;
		},
		(work) => {
			saving = work();
		},
		() => [
			{ name: 'Alpha', slug: 'alpha' },
			{ name: 'Beta', slug: 'beta' },
		],
	);
	const busy = maintenanceBusy(
		new Control() as unknown as HTMLButtonElement,
		new Control() as unknown as HTMLSelectElement,
		team,
	);
	const load = async (): Promise<void> => {
		busy.set(true);
		try {
			await team.apply();
		} finally {
			busy.set(false);
		}
	};
	return {
		boxes,
		countdown,
		faultRecipient,
		pulseMotion,
		controls: [...boxes, countdown, faultRecipient, pulseMotion],
		load,
		saves,
		saving: () => saving,
		status,
		values,
	};
}

test('Team values are hidden and disabled until the saved settings arrive', async () => {
	let resolve!: (value: typeof settings) => void;
	const fixture = setup(() => new Promise((done) => (resolve = done)));
	const loading = fixture.load();
	expect(fixture.status.textContent).toBe('Loading team settings…');
	expect(fixture.values.hidden).toBe(true);
	expect(fixture.controls.every((control) => control.disabled)).toBe(true);
	for (const control of fixture.controls) control.dispatchEvent(new Event('change'));
	expect(fixture.saves).toEqual([]);
	resolve(settings);
	await loading;
	expect(fixture.status.hidden).toBe(true);
	expect(fixture.values.hidden).toBe(false);
	expect(fixture.controls.every((control) => !control.disabled)).toBe(true);
	expect(fixture.boxes.map((box) => box.checked)).toEqual([true, false, true, true]);
	expect(fixture.countdown.value).toBe('30');
	expect(fixture.faultRecipient.value).toBe('alpha');
	expect(fixture.faultRecipient.options.map(({ text, value }) => [text, value])).toEqual([
		['Nobody (show alerts here only)', ''],
		['Alpha', 'alpha'],
		['Beta', 'beta'],
	]);
});

test('the unchecked hold setting keeps the countdown editable and saves both choices', async () => {
	let stored = { ...settings, autoHold: false };
	const fixture = setup(
		() => Promise.resolve(stored),
		(patch) => {
			stored = { ...stored, ...patch };
			return Promise.resolve(stored);
		},
	);
	await fixture.load();
	const autoHold = fixture.boxes[2];
	expect(autoHold.checked).toBe(false);
	expect(fixture.countdown.value).toBe('30');
	expect(fixture.countdown.disabled).toBe(false);
	for (const checked of [true, false]) {
		autoHold.checked = checked;
		autoHold.dispatchEvent(new Event('change'));
		await fixture.saving();
		await fixture.load();
		expect(autoHold.checked).toBe(checked);
	}
	expect(fixture.saves).toEqual([{ autoHold: true }, { autoHold: false }]);
});

test('a failed reload keeps Team settings disabled until a successful retry', async () => {
	let refuseRead = true;
	const fixture = setup(() =>
		refuseRead ? Promise.reject(new Error('Read refused')) : Promise.resolve(settings),
	);
	expect(await fixture.load().catch((error: unknown) => error)).toEqual(
		new Error('Read refused'),
	);
	expect(fixture.status.textContent).toBe('Team settings could not be loaded.');
	expect(fixture.status.hidden).toBe(false);
	expect(fixture.values.hidden).toBe(true);
	expect(fixture.controls.every((control) => control.disabled)).toBe(true);
	for (const control of fixture.controls) control.dispatchEvent(new Event('change'));
	expect(fixture.saves).toEqual([]);

	refuseRead = false;
	await fixture.load();
	for (const box of fixture.boxes) {
		const stored = box.checked;
		box.checked = !stored;
		box.dispatchEvent(new Event('change'));
		expect(await fixture.saving().catch((error: unknown) => error)).toEqual(
			new Error('Save refused'),
		);
		expect(box.checked).toBe(stored);
	}
	fixture.countdown.value = '90';
	fixture.countdown.dispatchEvent(new Event('change'));
	expect(await fixture.saving().catch((error: unknown) => error)).toEqual(
		new Error('Save refused'),
	);
	expect(fixture.countdown.value).toBe('30');
	fixture.faultRecipient.value = 'beta';
	fixture.faultRecipient.dispatchEvent(new Event('change'));
	expect(await fixture.saving().catch((error: unknown) => error)).toEqual(
		new Error('Save refused'),
	);
	expect(fixture.faultRecipient.value).toBe('alpha');
	fixture.pulseMotion.value = 'reduced';
	fixture.pulseMotion.dispatchEvent(new Event('change'));
	expect(await fixture.saving().catch((error: unknown) => error)).toEqual(
		new Error('Save refused'),
	);
	expect(fixture.pulseMotion.value).toBe('system');
	expect(fixture.saves).toEqual([
		{ wakeOnMention: false },
		{ claudeDelivery: 'live' },
		{ autoHold: false },
		{ autoHeadDown: false },
		{ holdSeconds: 90 },
		{ roomWakeFaultRecipient: 'beta' },
		{ pulseMotion: 'reduced' },
	]);

	refuseRead = true;
	expect(await fixture.load().catch((error: unknown) => error)).toEqual(
		new Error('Read refused'),
	);
	expect(fixture.values.hidden).toBe(true);
	expect(fixture.controls.every((control) => control.disabled)).toBe(true);
});
