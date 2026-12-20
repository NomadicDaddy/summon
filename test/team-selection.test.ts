import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';

import type { TeamEvent, TeamSnapshot } from '../src/desktop/types.ts';

import { createTeamTimers } from '../src/desktop/team-timers.ts';
import { Team } from '../src/desktop/team.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = process.env.SUMMON_HOME;
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});
afterEach(async () => {
	mock.restore();
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

function harness(running: string[] = [], allowLaunch = false) {
	const events: TeamEvent[] = [];
	const terminal = {
		pid: 1,
		onData: () => ({ dispose: () => {} }),
		onExit: () => ({ dispose: () => {} }),
		write: () => {},
		resize: () => {},
		kill: () => {},
	};
	const spawn = mock(() => {
		if (!allowLaunch) throw new Error('Unexpected provider launch');
		return terminal;
	});
	const team = new Team('bun', 'cli.ts', (event) => events.push(event), spawn);
	for (const slug of running)
		team.sessions.set(slug, {
			launch: { nonce: 'fixture', since: new Date().toISOString() },
			agent: {
				slug,
				name: slug,
				provider: 'codex',
				memberType: 'teammate',
				cwd: fixture.root,
				status: 'running',
			},
			pty: terminal,
			previousActivityNonce: undefined,
			terminalNotices: false,
		});
	const snapshot = spyOn(team, 'snapshot').mockImplementation(() =>
		Promise.resolve({ agents: [], selected: team.selected }),
	);
	return {
		team,
		snapshot,
		spawn,
		selections: () =>
			events.flatMap((event) => (event.type === 'snapshot' ? [event.value.selected] : [])),
	};
}
function deferred() {
	let resolve: (value: TeamSnapshot) => void = () => {};
	const promise = new Promise<TeamSnapshot>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test('an older offline lookup cannot replace a newer running-member selection', async () => {
	const h = harness(['beta']);
	const older = h.team.select('alpha');
	await h.team.select('beta');
	await older;
	expect(h.team.selected).toBe('beta');
	expect(h.selections()).toEqual(['beta']);
});

test('two offline lookups still select the last requested member', async () => {
	const h = harness();
	await Promise.all([h.team.select('alpha'), h.team.select('beta')]);
	expect(h.team.selected).toBe('beta');
	expect(h.selections()).toEqual(['beta']);
});

test('an older completed snapshot cannot repaint a newer selection', async () => {
	const h = harness(['alpha', 'beta']);
	const gate = deferred();
	h.snapshot.mockImplementationOnce(() => gate.promise);
	const older = h.team.select('alpha');
	await h.team.select('beta');
	gate.resolve({ agents: [], selected: 'alpha' });
	await older;
	expect(h.team.selected).toBe('beta');
	expect(h.selections()).toEqual(['beta']);
});

test('same-member requests suppress an older pending snapshot too', async () => {
	const h = harness(['alpha']);
	const gate = deferred();
	h.snapshot.mockImplementationOnce(() => gate.promise);
	const older = h.team.select('alpha');
	await h.team.select('alpha');
	gate.resolve({ agents: [], selected: 'alpha' });
	await older;
	expect(h.selections()).toEqual(['alpha']);
});

test('a routine publish cannot restore a selection changed during its snapshot', async () => {
	const h = harness(['beta']);
	h.team.selected = 'alpha';
	const gate = deferred();
	h.snapshot.mockImplementationOnce(() => gate.promise);
	const refresh = h.team.publish();
	await h.team.select('beta');
	gate.resolve({ agents: [], selected: 'alpha' });
	await refresh;
	expect(h.selections()).toEqual(['beta']);
});

test('a normal refresh still publishes when selection is unchanged', async () => {
	const h = harness();
	h.team.selected = 'alpha';
	await h.team.publish();
	expect(h.selections()).toEqual(['alpha']);
});

test('a newer missing member cancels an older pending lookup without changing the prior selection', async () => {
	const h = harness(['beta']);
	h.team.selected = 'beta';
	const older = h.team.select('alpha');
	expect(await h.team.select('missing').catch((error: unknown) => String(error))).toContain(
		'Agent no longer exists.',
	);
	await older;
	expect(h.team.selected).toBe('beta');
	expect(h.selections()).toEqual([]);
});

test('a stale missing-member lookup cannot report an error after a valid newer choice', async () => {
	const h = harness(['beta']);
	const older = h.team.select('missing');
	await h.team.select('beta');
	expect(await older).toBeUndefined();
	expect(h.team.selected).toBe('beta');
	expect(h.selections()).toEqual(['beta']);
});

test('Start registers one launch without waiting for roster publication', async () => {
	const h = harness([], true);
	const pendingRoster = deferred();
	h.snapshot.mockImplementationOnce(() => pendingRoster.promise);
	const start = Promise.all([h.team.start('alpha'), h.team.start('alpha')]);
	try {
		const settled = await Promise.race([
			start.then(() => true),
			Bun.sleep(1500).then(() => false),
		]);
		expect(settled).toBe(true);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.snapshot).toHaveBeenCalledTimes(1);
		expect(h.team.sessions.get('alpha')?.agent.status).toBe('running');
		expect(h.selections()).toEqual([]);
	} finally {
		pendingRoster.resolve({ agents: [], selected: 'alpha' });
		await start;
	}
	expect(h.selections()).toEqual(['alpha']);
});

test('a roster started before launch cannot overwrite the post-launch roster for the same seat', async () => {
	const h = harness([], true);
	h.team.selected = 'alpha';
	const older = deferred();
	h.snapshot.mockImplementationOnce(() => older.promise);
	const publish = h.team.publish();
	try {
		await h.team.start('alpha');
		expect(h.spawn).toHaveBeenCalledTimes(1);
		expect(h.selections()).toEqual(['alpha']);
	} finally {
		older.resolve({ agents: [], selected: 'alpha' });
		await publish;
	}
	expect(h.selections()).toEqual(['alpha']);
});

test('a failed post-launch roster does not fail Start', async () => {
	const h = harness([], true);
	h.snapshot.mockRejectedValueOnce(new Error('Roster unavailable'));
	await h.team.start('alpha');
	expect(h.team.sessions.get('alpha')?.agent.status).toBe('running');
	expect(h.spawn).toHaveBeenCalledTimes(1);
	await h.team.publish();
	expect(h.selections()).toEqual(['alpha']);
});

test('a roster timer that started before launch cannot replace the launched roster', async () => {
	const h = harness([], true);
	h.team.selected = 'alpha';
	const older = deferred();
	const entered = Promise.withResolvers<undefined>();
	h.snapshot.mockImplementationOnce(() => {
		entered.resolve(undefined);
		return older.promise;
	});
	const timerEvents: TeamEvent[] = [];
	const timers = createTeamTimers({
		team: h.team,
		send: (event) => timerEvents.push(event),
		canSend: () => true,
		halted: () => false,
		initialCursor: 0,
		previousTeamStart: null,
	});
	const poll = timers.checkRoster();
	try {
		await entered.promise;
		await h.team.start('alpha');
		expect(h.selections()).toEqual(['alpha']);
	} finally {
		older.resolve({ agents: [], selected: 'alpha' });
		await poll;
		await timers.stop();
	}
	expect(h.selections()).toEqual(['alpha']);
	expect(timerEvents).toEqual([]);
});

test('a failed Start publishes the selection whose previous refresh it superseded', async () => {
	const h = harness([], true);
	const older = deferred();
	const entered = Promise.withResolvers<undefined>();
	h.snapshot.mockImplementationOnce(() => {
		entered.resolve(undefined);
		return older.promise;
	});
	h.spawn.mockImplementationOnce(() => {
		throw new Error('Launch failed');
	});
	const selection = h.team.select('alpha');
	try {
		await entered.promise;
		const failure = await h.team.start('alpha').catch((error: unknown) => error);
		expect(String(failure)).toBe('Error: Launch failed');
		expect(h.selections()).toEqual(['alpha']);
	} finally {
		older.resolve({ agents: [], selected: 'alpha' });
		await selection;
	}
	expect(h.selections()).toEqual(['alpha']);
});

test('selecting a different seat during the launch refresh keeps the newer selection', async () => {
	const h = harness([], true);
	const older = deferred();
	h.snapshot.mockImplementationOnce(() => older.promise);
	try {
		await h.team.start('alpha');
		await h.team.select('beta');
		expect(h.team.sessions.get('alpha')?.agent.status).toBe('running');
	} finally {
		older.resolve({ agents: [], selected: 'alpha' });
		await older.promise;
	}
	expect(h.selections()).toEqual(['beta']);
});
