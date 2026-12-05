import { expect, mock, test } from 'bun:test';

import { mailHarness } from './fixtures/mail-harness.ts';
import { stopHarness } from './fixtures/stop-harness.ts';

type Handler = (event: object, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const checked: string[] = [];
await mock.module('electron', () => ({
	BrowserWindow: {},
	dialog: {},
	ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
}));
await mock.module('../src/desktop/launch-check.ts', () => ({
	checkLaunch: (slug: string) => {
		checked.push(slug);
		return Promise.resolve();
	},
	installedProviders: () => Promise.resolve([]),
}));
const { maintenanceIpc } = await import('../src/desktop/maintenance-ipc.ts');

test('sidebar start preserves the current pane and default start still selects its target', async () => {
	const fixture = await mailHarness();
	const previous = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = fixture.records;
	const { team } = stopHarness();
	try {
		await team.select('alpha');
		maintenanceIpc(team, () => {});
		const start = handlers.get('team:start');
		if (!start) throw new Error('team:start was not registered');
		const invalid = await Promise.resolve(start({}, 'beta', 'false')).catch(
			(error: unknown) => error,
		);
		expect(invalid).toEqual(new Error('Invalid select option.'));
		expect(checked).toEqual([]);
		await start({}, 'Beta', false);
		expect(team.sessions.get('beta')?.agent.status).toBe('running');
		expect(team.selected).toBe('alpha');
		await start({}, 'Beta');
		expect(team.selected).toBe('beta');
		expect(checked).toEqual(['beta', 'beta']);
	} finally {
		await team.shutdown();
		if (previous === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = previous;
		await fixture.dispose();
	}
});
