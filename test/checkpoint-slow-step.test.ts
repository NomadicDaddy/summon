import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { SlowCheckpoint } from '../src/checkpoint-steps.ts';

import { sendHuman } from '../src/local-room-access.ts';
import { sendMessage } from '../src/mailbox.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const real = { ...(await import('../src/checkpoint-steps.ts')) };
const attention = { ...(await import('../src/mail-attention.ts')) };
/** How long a checkpoint may take here before it counts as slow, and how long the holds take. */
let slowAfter = real.SLOW_CHECKPOINT_MS;
let holds = (): Promise<unknown> => Promise.resolve();
await mock.module('../src/checkpoint-steps.ts', () => ({
	...real,
	withCheckpointSteps: <T>(
		name: string,
		action: Parameters<typeof real.withCheckpointSteps<T>>[1],
	) => real.withCheckpointSteps(name, action, slowAfter),
}));
await mock.module('../src/mail-attention.ts', () => ({
	...attention,
	ownHolds: async (name: string) => {
		await holds();
		return attention.ownHolds(name);
	},
}));
const { checkpoint } = await import('../src/checkpoint.ts');
const { slowCheckpointsPath, withCheckpointSteps } = real;

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = {
	SUMMON_HOME: process.env.SUMMON_HOME,
	SUMMON_AGENT: process.env.SUMMON_AGENT,
	SUMMON_NONCE: process.env.SUMMON_NONCE,
};
beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	Reflect.deleteProperty(process.env, 'SUMMON_AGENT');
	slowAfter = real.SLOW_CHECKPOINT_MS;
	holds = () => Promise.resolve();
});
afterEach(async () => {
	for (const [key, value] of Object.entries(previous))
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	await fixture.dispose();
});

/** From here on, commands come from alpha's own session. */
function asAlpha(): void {
	process.env.SUMMON_AGENT = 'alpha';
	process.env.SUMMON_NONCE = 'test-launch';
}
async function entries(): Promise<SlowCheckpoint[]> {
	return JSON.parse(await readFile(slowCheckpointsPath('alpha'), 'utf8')) as SlowCheckpoint[];
}
async function until(ready: () => Promise<boolean>): Promise<void> {
	for (let look = 0; look < 400; look++) {
		if (await ready().catch(() => false)) return;
		await Bun.sleep(25);
	}
	throw new Error('It never happened.');
}

test('a slow step leaves its name and times, without a word of the messages', async () => {
	await sendHuman('Room secret');
	await sendMessage('beta', 'alpha', 'Mail secret');
	asAlpha();
	slowAfter = 20;
	let seen: SlowCheckpoint | undefined;
	// The holds end only when the entry has been seen while they were running.
	holds = () =>
		until(async () => {
			seen = (await entries()).at(-1);
			return seen?.current === 'holds';
		});
	expect(await checkpoint()).toMatchObject({ changed: true });
	expect(seen).toMatchObject({ outcome: 'running', mail: { headers: 1, texts: 1 } });

	const saved = await entries();
	expect(saved).toHaveLength(1);
	const [entry] = saved;
	expect(entry).toMatchObject({ outcome: 'finished', mail: { headers: 1, texts: 1 } });
	expect(entry?.current).toBeUndefined();
	expect(entry?.steps.map(({ step }) => step)).toEqual([
		'saved-state',
		'telegram',
		'room',
		'mailbox',
		'holds',
		'saving',
	]);
	const sum = entry?.steps.reduce((total, { ms }) => total + ms, 0) ?? 0;
	expect(Math.abs(sum - (entry?.totalMs ?? 0))).toBeLessThanOrEqual(10);
	expect(await readFile(slowCheckpointsPath('alpha'), 'utf8')).not.toMatch(/secret|beta/);
});

test('a checkpoint that is ended from outside leaves the step it was in', async () => {
	const child = Bun.spawn({
		cmd: [process.execPath, `${import.meta.dir}/fixtures/stuck-checkpoint.ts`],
		env: { ...process.env },
		stdout: 'ignore',
		stderr: 'ignore',
		windowsHide: true,
	});
	try {
		await until(async () => (await entries()).at(-1)?.current === 'mailbox');
	} finally {
		child.kill();
		await child.exited;
	}
	expect(await entries()).toMatchObject([
		{ outcome: 'running', current: 'mailbox', mail: { headers: 2, texts: 0 } },
	]);
});

test('a quick checkpoint writes nothing', async () => {
	await sendHuman('Hello');
	asAlpha();
	expect(await checkpoint()).toMatchObject({ changed: true });
	expect(await Bun.file(slowCheckpointsPath('alpha')).exists()).toBe(false);
});

test('an entry that cannot be saved changes nothing for the checkpoint', async () => {
	await sendHuman('Hello');
	asAlpha();
	// A folder in its place can neither be read nor replaced.
	await mkdir(slowCheckpointsPath('alpha'), { recursive: true });
	slowAfter = 1;
	holds = () => Bun.sleep(30);
	const first = await checkpoint();
	expect(first).toMatchObject({ changed: true, more: true });
	expect(await checkpoint()).toMatchObject({ receipt: first.receipt });
	expect(await checkpoint(String(first.receipt))).toMatchObject({ package: { phase: 'final' } });
}, 30_000);

test('only the newest 20 entries stay, a damaged file is replaced, and a failure is named', async () => {
	await mkdir(dirname(slowCheckpointsPath('alpha')), { recursive: true });
	await writeFile(slowCheckpointsPath('alpha'), '{"cut');
	for (let run = 0; run < 21; run++) await withCheckpointSteps('alpha', () => Bun.sleep(3), 1);
	const failing = withCheckpointSteps(
		'alpha',
		async (steps) => {
			steps.enter('room');
			await Bun.sleep(3);
			throw new Error('Room secret');
		},
		1,
	);
	expect(await failing.catch((error: unknown) => String(error))).toBe('Error: Room secret');
	const saved = await entries();
	expect(saved).toHaveLength(20);
	expect(new Set(saved.map(({ began }) => began)).size).toBe(20);
	expect(saved.at(-1)).toMatchObject({ outcome: 'failed' });
	expect(saved.at(-1)?.steps.map(({ step }) => step)).toEqual(['saved-state', 'room']);
	expect(JSON.stringify(saved)).not.toContain('secret');
});
