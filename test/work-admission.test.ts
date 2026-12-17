import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { initializeActivity } from '../src/agent-activity.ts';
import { saveHeadDown, sessionHeartbeat } from '../src/head-down-model.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { encodeScheduleState, storeScheduleState } from '../src/schedule-store.ts';
import { createSchedule, dispatchSchedules, listSchedules } from '../src/schedules.ts';
import { currentSlotRequest } from '../src/slot-grant.ts';
import { withSlotLeaseLock } from '../src/slot-lease.ts';
import { newRecord, saveAgent } from '../src/store.ts';
import { changeTeamDrain, workAdmissionStatus } from '../src/work-admission.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

const previous = process.env.SUMMON_HOME;
const nonce = 'test-launch';
const pin = 'fe4c57f11f52cf1a67613670a0049adf340eb650';
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
});

afterEach(async () => {
	if (previous === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous;
	await fixture.dispose();
});

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
	const child = Bun.spawn(['git', ...args], {
		cwd,
		env,
		stdout: 'pipe',
		stderr: 'pipe',
		windowsHide: true,
	});
	const [code, out, error] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, output: out + error, error };
}

async function hookFixture() {
	const root = join(fixture.root, 'repo');
	await mkdir(root);
	expect((await git(root, ['init', '--quiet'])).code).toBe(0);
	expect((await git(root, ['config', 'core.hooksPath', '.git/hooks'])).code).toBe(0);
	await mkdir(join(root, '.githooks'));
	await mkdir(join(root, 'scripts'));
	const preflight = await readFile(
		join(import.meta.dir, '../.githooks/pre-commit-first'),
		'utf8',
	);
	await writeFile(join(root, '.githooks/pre-commit-first'), preflight, { mode: 0o755 });
	const entry = pathToFileURL(join(import.meta.dir, '../scripts/check-work-admission.ts')).href;
	await writeFile(
		join(root, 'scripts/check-work-admission.ts'),
		`import ${JSON.stringify(entry)};\n`,
	);
	await writeFile(
		join(root, '.git/hooks/pre-commit'),
		[
			'#!/bin/sh',
			'.githooks/pre-commit-first || exit $?',
			'if [ -n "${TEST_HOOK_READY:-}" ]; then',
			'  : > "$TEST_HOOK_READY"',
			'  while [ ! -f "$TEST_HOOK_RELEASE" ]; do sleep 0.02; done',
			'fi',
			'printf "checks began\\n"',
			'',
		].join('\n'),
		{ mode: 0o755 },
	);
	return (seat: string, overrides: NodeJS.ProcessEnv = {}) =>
		git(root, ['hook', 'run', 'pre-commit'], {
			...process.env,
			PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
			SUMMON_HOME: fixture.records,
			SUMMON_AGENT: seat,
			SUMMON_NONCE: nonce,
			...overrides,
		});
}

test('a drain waits for a Git hook admitted before the drain', async () => {
	const hook = await hookFixture();
	const ready = join(fixture.root, 'hook-ready');
	const release = join(fixture.root, 'hook-release');
	const running = hook('alpha', { TEST_HOOK_READY: ready, TEST_HOOK_RELEASE: release });
	let drainId: string;
	try {
		const until = Date.now() + 4_000;
		while (!(await Bun.file(ready).exists()) && Date.now() < until) await Bun.sleep(20);
		expect(await Bun.file(ready).exists()).toBe(true);
		drainId = (await changeTeamDrain('begin')).id;
		expect((await workAdmissionStatus()).inFlight[0]).toMatchObject({
			kind: 'hook',
			seat: 'alpha',
		});
		const rejection = await changeTeamDrain('ack', drainId).catch((error: unknown) => error);
		expect(rejection instanceof Error && rejection.message).toContain('in-flight');
	} finally {
		await writeFile(release, '');
		expect((await running).output).toContain('checks began');
	}
	expect(
		(await changeTeamDrain('ack', drainId)).requestToAcknowledgementMs,
	).toBeGreaterThanOrEqual(0);
	expect((await workAdmissionStatus()).overlaps[0]?.observedOverlapMs).toBeGreaterThanOrEqual(0);
});

async function dueSchedule() {
	const item = await createSchedule({
		owner: 'alpha',
		title: 'Fixture task',
		prompt: 'This content must not enter admission telemetry.',
		everyMinutes: 1,
	});
	const state = await listSchedules();
	const schedule = state.schedules[0];
	if (!schedule) throw new Error('Fixture schedule missing.');
	schedule.nextDueAt = 0;
	await writeFile(
		join(fixture.records, 'schedules', 'state.json'),
		encodeScheduleState(storeScheduleState(state)),
	);
	return item.id;
}

test('a drain arriving during admission blocks the claim and the Git hook before checks', async () => {
	const schedule = await dueSchedule();
	let drainId = '';
	await dispatchSchedules(
		async () => {
			drainId = (await changeTeamDrain('begin')).id;
			return true;
		},
		() => Promise.resolve(),
		100,
	);
	const waiting = await listSchedules();
	expect(waiting.runs).toHaveLength(0);
	expect(waiting.schedules[0]).toMatchObject({
		id: schedule,
		nextDueAt: 0,
		deferred: { admission: { reason: 'team-drain', windowId: drainId } },
	});
	const hook = await hookFixture();
	const refused = await hook('alpha');
	expect(refused.code).toBe(1);
	expect(refused.output).not.toContain('checks began');
	expect(refused.error).toContain(drainId);
	expect((await hook('')).output).toContain('checks began');
	const stateFile = join(fixture.records, 'runtime/team-window/work-admission.json');
	const stateText = await readFile(stateFile, 'utf8');
	await writeFile(stateFile, '{not valid');
	expect((await hook('alpha')).error).toContain('Cannot verify');
	await unlink(stateFile);
	expect((await hook('alpha')).error).toContain('Cannot verify');
	await writeFile(stateFile, stateText);
	const other = await mailHarness();
	try {
		expect((await hook('beta', { SUMMON_HOME: other.records })).output).toContain(
			'checks began',
		);
	} finally {
		await other.dispose();
	}
	await changeTeamDrain('clear', drainId);
	await dispatchSchedules(
		() => Promise.resolve(true),
		async () => {
			drainId = (await changeTeamDrain('begin')).id;
			expect((await workAdmissionStatus()).inFlight[0]).toMatchObject({
				kind: 'schedule',
				workId: schedule,
			});
			const rejection = await changeTeamDrain('ack', drainId).catch(
				(error: unknown) => error,
			);
			expect(rejection instanceof Error && rejection.message).toContain('in-flight');
		},
		200,
	);
	await dispatchSchedules(
		() => Promise.resolve(true),
		() => Promise.resolve(),
		300,
	);
	const final = await listSchedules();
	expect(final.runs).toHaveLength(1);
	expect(final.runs[0]?.dueAt).toBe(0);
	expect(final.schedules[0]?.nextDueAt).toBe(60_000);
	expect(
		(await changeTeamDrain('ack', drainId)).requestToAcknowledgementMs,
	).toBeGreaterThanOrEqual(0);
	const status = await workAdmissionStatus();
	expect(status.overlaps[0]?.observedOverlapMs).toBeGreaterThanOrEqual(0);
	expect(status.drainTimings.at(-1)?.requestToAcknowledgementMs).toBeGreaterThanOrEqual(0);
	expect(JSON.stringify(status)).not.toContain('Fixture task');
});

test('quiet blocks before START and requires the exact current launch and lease', async () => {
	await saveAgent('steward', {
		...newRecord('steward', fixture.root, 'claude'),
		memberType: 'pm',
	});
	await initializeActivity('steward', nonce);
	await saveHeadDown('alpha', {
		id: randomUUID(),
		nonce,
		phase: 'active',
		goal: 'Fixture quiet window',
		completion: 'Finish',
		questionId: 1,
	});
	await sessionHeartbeat('alpha', nonce);
	expect((await fixture.run(['--slot-grant', 'request', 'Fixture work'], 'alpha')).code).toBe(0);
	const request = await currentSlotRequest('alpha');
	if (!request) throw new Error('Fixture slot request missing.');
	expect(
		(await fixture.run(['--slot-grant', 'issue', 'alpha', request.id, 'A'], 'steward')).code,
	).toBe(0);
	const begin = ['--admission', 'quiet', 'begin', 'alpha', request.id, 'fixture-run'];
	expect((await fixture.run(begin, 'beta')).code).toBe(1);
	const hook = await hookFixture();
	expect((await hook('alpha', { SUMMON_NONCE: 'stale' })).output).toContain('checks began');

	const runtime = join(fixture.records, 'runtime');
	const competingLease = {
		id: randomUUID(),
		owner: { seat: 'beta', nonce },
		run: 'competing-run',
		source: pin,
		acquiredAt: new Date().toISOString(),
	};
	let concurrentBegin: ReturnType<typeof fixture.run> | undefined;
	try {
		await withSlotLeaseLock(async () => {
			concurrentBegin = fixture.run(begin, 'steward');
			const until = Date.now() + 3_000;
			let candidates: string[];
			do {
				candidates = (await readdir(runtime)).filter(
					(name) =>
						name.startsWith('slot-leases.json.lock.') && name.endsWith('.pending'),
				);
				if (candidates.length > 1) break;
				await Bun.sleep(20);
			} while (Date.now() < until);
			expect(candidates.length).toBe(2);
			expect((await workAdmissionStatus()).quiet).toBeUndefined();
			await atomicWrite(
				join(runtime, 'slot-leases.json'),
				JSON.stringify({
					version: 1,
					slots: { A: { active: competingLease, settlements: [] } },
				}),
			);
		});
	} finally {
		const result = await concurrentBegin;
		expect(result?.code).toBe(1);
		expect(result?.error).toContain('Declare quiet before the workload acquires this slot');
	}
	expect(
		(await fixture.run(['--slot', 'release', 'A', competingLease.id, 'Fixture exited'], 'beta'))
			.code,
	).toBe(0);
	const quiet = await fixture.run(begin, 'steward');
	expect(quiet.code).toBe(0);
	expect(JSON.parse(quiet.out)).toHaveProperty('requestToGrantMs');
	expect((await hook('beta')).output).not.toContain('checks began');
	const leaseResult = await fixture.run(['--slot', 'acquire', 'A', 'fixture-run', pin], 'alpha');
	expect(leaseResult.code).toBe(0);
	const lease = JSON.parse(leaseResult.out) as { id: string };
	const start = ['--admission', 'quiet', 'start', request.id];
	expect((await fixture.run([...start, randomUUID()], 'alpha')).code).toBe(1);
	expect((await hook('alpha', { SUMMON_WORK_LEASE: lease.id })).code).toBe(1);
	const started = await fixture.run([...start, lease.id], 'alpha');
	expect(started.code).toBe(0);
	expect(JSON.parse(started.out)).toHaveProperty('grantToStartMs');
	expect((await hook('alpha', { SUMMON_WORK_LEASE: lease.id })).output).toContain('checks began');
	expect((await hook('beta', { SUMMON_WORK_LEASE: lease.id })).code).toBe(1);
	expect((await hook('alpha', { SUMMON_NONCE: 'stale', SUMMON_WORK_LEASE: lease.id })).code).toBe(
		1,
	);
	expect(
		(await fixture.run(['--slot', 'release', 'A', lease.id, 'Fixture exited'], 'alpha')).code,
	).toBe(0);
	await initializeActivity('alpha', 'replacement-launch');
	const stale = await hook('beta');
	expect(stale.code).toBe(1);
	expect(stale.output).not.toContain('checks began');
	expect(stale.error).toContain('Cannot verify');
	expect((await fixture.run(['--admission', 'quiet', 'clear', request.id], 'steward')).code).toBe(
		0,
	);
	expect((await workAdmissionStatus()).quietTimings[0]?.grantToStartMs).toBeGreaterThanOrEqual(0);
	expect((await hook('beta')).output).toContain('checks began');
});
