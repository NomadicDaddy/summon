// Shared set-up for the stand-in tests (stand-in plan r4/r5): real run roots in the OS temp folder,
// each with a stand-in store, a canary home and the stand-ins in its bin, and a seat launch's env.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canaryChildEnv, makeCanaryHome } from '../scripts/radio/canary.ts';
import { setupStore } from '../scripts/radio/engine-setup.ts';
import { parseScript, seatStatuses } from '../scripts/radio/script.ts';
import { buildStandIns, type StandIns } from '../scripts/radio/stand-in-env.ts';
import { slugFor } from '../src/store.ts';

const script = parseScript(
	JSON.parse(
		await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'ryan-2min.json'), 'utf8'),
	) as unknown,
);
const spec = script.store;
export const STATUSES = seatStatuses(spec, slugFor);
export const SLOW = 120_000;

const folders: string[] = [];

/** Remove every folder the tests made, newest first. */
export async function cleanUp(): Promise<void> {
	for (const path of folders.splice(0).reverse())
		await rm(path, { recursive: true, force: true });
}

export async function temp(prefix: string): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), prefix));
	folders.push(path);
	return path;
}

export interface Run {
	root: string;
	store: string;
	home: string;
	bin: string;
}

/** A run root as the player makes it for a stand-in script, with stand-ins copied from `from`. */
export async function makeRun(from?: StandIns, prefix = 'summon-radio-'): Promise<Run> {
	const root = await temp(prefix);
	const base = await temp('summon-radio-base-');
	const store = join(root, 'team-task-mackerel');
	await setupStore(spec, store, [base], 'stand-in');
	const home = await makeCanaryHome(root);
	const bin = join(root, 'bin');
	if (from) await cp(from.bin, bin, { recursive: true });
	return { root, store, home, bin };
}

/** Build the stand-ins once into a fresh run root. */
export async function firstRun(): Promise<{ run: Run; standIns: StandIns }> {
	const run = await makeRun();
	return { run, standIns: await buildStandIns(run.root, STATUSES) };
}

/** What the session host writes for a launch before it starts the provider (session.ts:115). */
export async function launchActivity(run: Run, slug: string, nonce: string): Promise<string> {
	const folder = join(run.store, 'runtime', slug);
	await mkdir(folder, { recursive: true });
	const path = join(folder, 'activity.json');
	const now = new Date().toISOString();
	await writeFile(
		path,
		JSON.stringify({
			launch: {
				phase: 'connecting',
				since: now,
				evidence: 'owned-process-spawn',
				provider: 'claude',
			},
			workingOn: '',
			state: 'idle',
			updatedAt: now,
			nonce,
		}),
	);
	return path;
}

/** A seat launch's environment: the canary home plus the three variables session.ts sets. */
export function seatEnv(run: Run, slug: string, nonce: string): Record<string, string> {
	return {
		...canaryChildEnv(run.home),
		SUMMON_HOME: run.store,
		SUMMON_AGENT: slug,
		SUMMON_NONCE: nonce,
	};
}

/** Run an exe to its end, with nothing on stdin. */
export async function runExe(
	exe: string,
	args: string[],
	env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([exe, ...args], {
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}
