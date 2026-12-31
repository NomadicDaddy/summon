import { afterEach, beforeEach, expect, test } from 'bun:test';

import type { Answer } from '../src/first-answer.ts';
import type { LaunchChoice } from '../src/launch-choice.ts';

import { readActivityNotes } from '../src/activity-notes.ts';
import { launchChoiceControl } from '../src/desktop/launch-choice-control.ts';
import { recordTerminalDraft } from '../src/desktop/terminal-draft.ts';
import { locked } from '../src/mail-files.ts';
import { acquireSlotLease } from '../src/slot-lease.ts';
import { loadAgent, recordPath, updateAgentRecord } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { idleThenBusy, stopHarness } from './fixtures/stop-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const saved = { ...process.env };
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	delete process.env.SUMMON_AGENT;
});
afterEach(async () => {
	for (const name of ['SUMMON_HOME', 'SUMMON_AGENT', 'SUMMON_NONCE'] as const) {
		if (saved[name] === undefined) Reflect.deleteProperty(process.env, name);
		else process.env[name] = saved[name];
	}
	await fixture.dispose();
});

/** An idle session with an earlier choice, and answers that the test hands out itself. */
async function idle(beforeTerminate?: () => Promise<void>) {
	const { h, nonce, beginTurn, compact } = await idleThenBusy(beforeTerminate);
	await updateAgentRecord('alpha', (record) => {
		record.launchChoice = { model: 'sonnet' };
	});
	let answer: Answer | undefined;
	let checks = 0;
	const control = launchChoiceControl(
		h.team,
		() => Promise.resolve(),
		() => Bun.sleep(1),
		() => () => {
			checks += 1;
			return Promise.resolve(answer);
		},
	);
	return {
		h,
		nonce,
		beginTurn,
		compact,
		control,
		checks: () => checks,
		answers: (value: Omit<Answer, 'at'>) => {
			answer = { ...value, at: 1000 };
		},
		choice: async () => (await loadAgent('alpha'))?.launchChoice,
		errors: () => h.events.flatMap((event) => (event.type === 'error' ? [event.message] : [])),
	};
}

async function until(done: () => Promise<boolean> | boolean): Promise<void> {
	for (let tries = 0; tries < 400; tries += 1) {
		if (await done()) return;
		await Bun.sleep(5);
	}
	throw new Error('It never happened.');
}
const phaseOf = async (control: ReturnType<typeof launchChoiceControl>) =>
	(await control.view('alpha')).result?.phase;
const notes = async () => (await readActivityNotes('alpha', Date.now())).map(({ text }) => text);

const wanted: LaunchChoice = { model: 'opus', effort: 'high' };

test('an idle teammate restarts with the choice, and only its new answer confirms it', async () => {
	const seat = await idle();
	const result = await seat.control.apply('alpha', seat.nonce, wanted);
	expect(result.phase).toBe('waiting');
	expect(await seat.choice()).toEqual(wanted);
	const live = seat.h.team.sessions.get('alpha');
	expect(live?.agent.status).toBe('running');
	expect(live?.launch.nonce).not.toBe(seat.nonce);
	await until(() => seat.checks() > 2);
	expect(await phaseOf(seat.control)).toBe('waiting');
	expect(await notes()).toEqual([]);
	seat.answers({ model: 'claude-opus-5-6', effort: 'high' });
	await until(async () => (await phaseOf(seat.control)) === 'confirmed');
	expect((await seat.control.view('alpha')).result).toMatchObject({
		text: 'Confirmed: Opus 5.6, high',
		answer: { model: 'claude-opus-5-6', effort: 'high', at: 1000 },
	});
	await until(async () => (await notes()).length > 0);
	expect(await notes()).toEqual(['You set model to opus, effort to high']);
	expect(seat.errors()).toEqual([]);
	await seat.h.team.shutdown();
});

test('another model or effort is a failure that also shows without the dialog', async () => {
	const seat = await idle();
	seat.answers({ model: 'claude-sonnet-5-6', effort: 'high' });
	await seat.control.apply('alpha', seat.nonce, wanted);
	await until(async () => (await phaseOf(seat.control)) === 'different');
	const { result } = await seat.control.view('alpha');
	expect(result?.previous).toEqual({ model: 'sonnet' });
	expect(result?.answer).toEqual({ model: 'claude-sonnet-5-6', effort: 'high', at: 1000 });
	expect(seat.errors()).toEqual(['Not confirmed: alpha answers with Sonnet 5.6, high.']);
	expect(await notes()).toEqual([]);
	await seat.h.team.shutdown();
});

test('a session that ends before its first answer says so', async () => {
	const seat = await idle();
	await seat.control.apply('alpha', seat.nonce, wanted);
	await seat.h.team.stop('alpha');
	await until(async () => (await phaseOf(seat.control)) === 'ended');
	expect(seat.errors()).toEqual(['alpha’s session ended before the first answer.']);
	// Once alpha has been started again, that is over and doesn't come back.
	await seat.h.team.start('alpha', false);
	expect(await phaseOf(seat.control)).toBeUndefined();
	await seat.h.team.stop('alpha');
	expect(await phaseOf(seat.control)).toBeUndefined();
	await seat.h.team.shutdown();
});

test('a turn, unsent text or a held slot leaves everything as it was', async () => {
	const seat = await idle();
	const session = seat.h.team.sessions.get('alpha');
	if (!session) throw new Error('Missing session.');
	const refused = async (reason: string) => {
		expect((await seat.control.view('alpha')).blocked).toBe(reason);
		const result = await seat.control.apply('alpha', seat.nonce, wanted);
		expect(result.phase).toBe('not-restarted');
		expect(result.text).toBe(`Not restarted: ${reason} Nothing was changed.`);
		expect(await seat.choice()).toEqual({ model: 'sonnet' });
		expect(seat.h.team.sessions.get('alpha')).toBe(session);
		expect(seat.h.terminated).toEqual([]);
	};
	recordTerminalDraft(session.pty, 'half a sentence', true, true);
	await refused('There is unsent text in alpha’s terminal.');
	recordTerminalDraft(session.pty, '\r', true, true);
	await seat.beginTurn();
	await refused('alpha is in the middle of a turn.');
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = seat.nonce;
	await acquireSlotLease('B', 'run-1', 'a'.repeat(40));
	delete process.env.SUMMON_AGENT;
	await refused('alpha holds slot B.');
	await seat.h.team.shutdown();
});

test('a turn that starts while the choice is saved stops nothing and puts the old one back', async () => {
	const seat = await idle();
	const stop = seat.h.team.stop.bind(seat.h.team);
	let stops = 0;
	seat.h.team.stop = (...args) => {
		stops += 1;
		return stop(...args);
	};
	// The save waits for this lock, so the first check is over when the turn begins.
	const { change } = await locked(`${recordPath('alpha')}.write-lock`, async () => {
		const pending = seat.control.apply('alpha', seat.nonce, wanted);
		await Bun.sleep(300);
		await seat.beginTurn();
		return { change: pending };
	});
	const result = await change;
	expect(result.text).toBe(
		'Not restarted: alpha is in the middle of a turn. Nothing was changed.',
	);
	expect(stops).toBe(0);
	expect(await seat.choice()).toEqual({ model: 'sonnet' });
	await seat.h.team.shutdown();
});

test('a stop that is not verified or throws puts the old choice back', async () => {
	for (const stop of [
		() => Promise.resolve({ verified: false as const, rootChecked: true, detail: 'x' }),
		() => Promise.reject(new Error('Access denied.')),
	]) {
		const seat = await idle();
		const original = seat.h.team.stop.bind(seat.h.team);
		seat.h.team.stop = stop;
		const result = await seat.control.apply('alpha', seat.nonce, wanted);
		expect(result.phase).toBe('not-restarted');
		expect(result.text).toContain('Your previous choice is back.');
		expect(await seat.choice()).toEqual({ model: 'sonnet' });
		expect(seat.errors()).toEqual([result.text]);
		seat.h.team.stop = original;
		await seat.h.team.shutdown();
	}
});

test('a choice somebody changed meanwhile is not overwritten when the old one comes back', async () => {
	const seat = await idle();
	seat.h.team.stop = async () => {
		await updateAgentRecord('alpha', (record) => {
			record.launchChoice = { model: 'haiku' };
		});
		throw new Error('Access denied.');
	};
	await seat.control.apply('alpha', seat.nonce, wanted);
	expect(await seat.choice()).toEqual({ model: 'haiku' });
});

test('a start that returns without a session is not called a restart', async () => {
	const seat = await idle();
	seat.h.team.start = () => Promise.resolve();
	const result = await seat.control.apply('alpha', seat.nonce, wanted);
	expect(result.phase).toBe('ended');
	expect(result.text).toBe(
		'alpha stopped but did not start again. Your choice is saved; start alpha to use it.',
	);
	expect(await seat.choice()).toEqual(wanted);
	await seat.h.team.shutdown();
});

test('a wake-up during the stop is the restart, with the new choice, and gets confirmed', async () => {
	let wake: Promise<void> | undefined;
	const seat = await idle(() => {
		wake ??= seat.h.team.start('alpha', false, 'mention');
		// The stop goes on once the wake-up has reserved the start; otherwise ours could be first.
		return Bun.sleep(50);
	});
	const starts: string[] = [];
	const start = seat.h.team.start.bind(seat.h.team);
	seat.h.team.start = async (...args) => {
		await start(...args);
		starts.push(seat.h.team.sessions.get('alpha')?.agent.status ?? 'none');
	};
	seat.answers({ model: 'claude-opus-5-6', effort: 'high' });
	const result = await seat.control.apply('alpha', seat.nonce, wanted);
	await wake;
	expect(result.phase).toBe('waiting');
	// Our own start came back while the old session was the only one on record.
	expect(starts).toContain('stopped');
	await until(async () => (await phaseOf(seat.control)) === 'confirmed');
	expect(seat.errors()).toEqual([]);
	await seat.h.team.shutdown();
});

test('a conversation that is being compacted is left to finish', async () => {
	const seat = await idle();
	await seat.compact();
	const result = await seat.control.apply('alpha', seat.nonce, wanted);
	expect(result.text).toBe(
		'Not restarted: alpha is compacting its conversation. Nothing was changed.',
	);
	expect(await seat.choice()).toEqual({ model: 'sonnet' });
	expect(seat.h.terminated).toEqual([]);
	await seat.h.team.shutdown();
});

test('a change for a session that was replaced, or a value off the list, is refused', async () => {
	const seat = await idle();
	for (const launch of ['another-launch', null]) {
		await expect(seat.control.apply('alpha', launch, wanted)).rejects.toThrow('has changed');
	}
	await Bun.sleep(20);
	await expect(seat.control.apply('alpha', seat.nonce, { model: '/clear' })).rejects.toThrow(
		'not offered',
	);
	await Bun.sleep(20);
	expect(await seat.choice()).toEqual({ model: 'sonnet' });
	expect(seat.h.terminated).toEqual([]);
	await seat.h.team.shutdown();
});

test('a teammate that is not running keeps the choice for its next start and is not started', async () => {
	const h = stopHarness();
	const control = launchChoiceControl(h.team, () => Promise.resolve());
	expect((await control.view('alpha')).launch).toBeNull();
	const result = await control.apply('alpha', null, { effort: 'max' });
	expect(result).toMatchObject({
		phase: 'saved',
		text: 'Saved. alpha starts with this from now on.',
	});
	expect((await loadAgent('alpha'))?.launchChoice).toEqual({ effort: 'max' });
	expect(h.team.sessions.size).toBe(0);
	await control.apply('alpha', null, {});
	expect((await loadAgent('alpha'))?.launchChoice).toBeUndefined();
	expect(await notes()).toEqual([
		'You set effort to max for the next start',
		'You cleared the set model and effort for the next start',
	]);
});

test('a teammate’s own session can’t change it, even through this code', async () => {
	const h = stopHarness();
	const control = launchChoiceControl(h.team, () => Promise.resolve());
	process.env.SUMMON_AGENT = 'alpha';
	await expect(control.apply('alpha', null, wanted)).rejects.toThrow('human operator only');
	await Bun.sleep(20);
	delete process.env.SUMMON_AGENT;
	expect((await loadAgent('alpha'))?.launchChoice).toBeUndefined();
});
