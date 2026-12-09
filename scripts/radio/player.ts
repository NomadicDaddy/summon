// Summon Radio, mode A: plays a script against the real Team Window and writes a 1920x1080, 24 fps
// mp4 (plan r9; docs/reference/summon-radio-engine.md). Usage:
//   bun run radio:play <script.json> <new output folder>
// Every run uses a new fabricated team in the OS temp folder, removed afterwards. This process's
// environment is never changed. Any failure stops the run with the step named.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Frame } from './cdp.ts';

import { canaryReport, makeCanaryHome, type ResolvedPaths } from './canary.ts';
import { concatList, encode, preflightTools, probeProblems, type TimedFrame } from './encode.ts';
import { baseNames, captureBases, setupStore, STORE_FOLDER } from './engine-setup.ts';
import { parseScript } from './script.ts';
import { checkRoster, runStep, type StepRecord } from './steps.ts';
import { verifyStore } from './store-check.ts';
import { electronPath, type Launched, launchWindow, mainPath, root, stopTree } from './window.ts';

const [scriptArg, outArg] = process.argv.slice(2);
if (!scriptArg || !outArg)
	throw new Error('Usage: bun run radio:play <script.json> <new output folder>');
const out = resolve(outArg);
const script = parseScript(JSON.parse(await readFile(resolve(scriptArg), 'utf8')) as unknown);

function git(...args: string[]): string {
	const result = Bun.spawnSync(['git', ...args], { cwd: root });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed.`);
	return result.stdout.toString().trim();
}

async function buildInfo(): Promise<{ commit: string; dirty: boolean; build: unknown }> {
	return {
		commit: git('rev-parse', 'HEAD'),
		dirty: git('status', '--porcelain').length > 0,
		build: JSON.parse(
			await readFile(join(root, 'dist', 'team', 'build.json'), 'utf8'),
		) as unknown,
	};
}

function message(error: unknown): string | null {
	if (error === undefined) return null;
	if (error instanceof Error) return error.message;
	return typeof error === 'string' ? error : 'A non-Error failure was thrown.';
}

// Preflight: every missing tool or build stops here, before anything is created.
preflightTools();
for (const path of [mainPath(), await electronPath()])
	if (!(await Bun.file(path).exists()))
		throw new Error(`Missing ${path}; run bun run build:team.`);
if (await stat(out).catch(() => undefined)) throw new Error(`${out} already exists.`);
await mkdir(join(out, 'frames'), { recursive: true });

const bases = captureBases();
const before = await baseNames(bases);
const temp = await mkdtemp(join(tmpdir(), 'summon-radio-'));
const store = join(temp, STORE_FOLDER);
const frames: TimedFrame[] = [];
const writes: Promise<number>[] = [];
let recordingStart = 0;
let window: Launched | undefined;
let failure: unknown;
const steps: StepRecord[] = [];
let verifyResolved: ResolvedPaths | undefined;
let canary: Awaited<ReturnType<typeof canaryReport>> | undefined;
let leftoverTemp: string | undefined;

function onFrame(frame: Frame): void {
	if (!recordingStart) return;
	const file = `frame-${String(frames.length).padStart(5, '0')}.jpg`;
	frames.push({ file, at: frame.at - recordingStart });
	writes.push(Bun.write(join(out, 'frames', file), Buffer.from(frame.data, 'base64')));
}

try {
	const built = await setupStore(script.store, store, bases);
	const home = await makeCanaryHome(temp);
	verifyResolved = await verifyStore(store, built, home);
	window = await launchWindow(temp, store, home, out, onFrame);
	const { cdp } = window;
	const metrics = (await cdp.send('Page.getLayoutMetrics')) as {
		cssVisualViewport: { clientWidth: number; clientHeight: number };
	};
	const { clientWidth, clientHeight } = metrics.cssVisualViewport;
	if (clientWidth !== 1920 || clientHeight !== 1080)
		throw new Error(
			`The page is ${String(clientWidth)}x${String(clientHeight)}, not 1920x1080.`,
		);
	await checkRoster(cdp, built.seats, 10_000);
	recordingStart = Date.now() / 1000;
	const clock = (): number => Date.now() / 1000 - recordingStart;
	await cdp.send('Page.startScreencast', {
		format: 'jpeg',
		quality: 85,
		maxWidth: 1920,
		maxHeight: 1080,
		everyNthFrame: 1,
	});
	for (const [index, step] of script.steps.entries()) {
		const wait = step.at - clock();
		if (wait > 0) await Bun.sleep(wait * 1000);
		steps.push(await runStep(cdp, step, index, clock(), clock));
	}
	const remaining = script.duration - clock();
	if (remaining > 0) await Bun.sleep(remaining * 1000);
	await cdp.send('Page.stopScreencast');
	await checkRoster(cdp, built.seats);
} catch (error: unknown) {
	failure = error;
} finally {
	window?.cdp.close();
	if (window)
		await stopTree(window.child).catch((error: unknown) => {
			// An earlier failure stays the reported one; the stop failure is still shown.
			if (failure) console.error(`Summon Radio: ${message(error)}`);
			failure ??= error;
		});
	await Promise.all(writes);
	// Read before the temp folder goes: anything under the canary's .summon would have hit a real base.
	canary = await canaryReport(join(temp, 'home')).catch((error: unknown) => {
		failure ??= error;
		return undefined;
	});
	// A file still held open (EBUSY on Windows) must not lose the result: record it and go on.
	await rm(temp, { recursive: true, force: true }).catch((error: unknown) => {
		leftoverTemp = temp;
		const reason = `Could not remove the run's temp folder ${temp}; remove it by hand.`;
		failure ??= new Error(reason, { cause: error });
	});
}
if (canary?.summonWrites.length)
	failure ??= new Error(
		`A child wrote under the canary .summon: ${canary.summonWrites.join(', ')}.`,
	);
if ((await baseNames(bases)) !== before)
	failure ??= new Error('A registered team folder changed during the run.');

const results: Record<string, unknown> = {
	script: resolve(scriptArg),
	duration: script.duration,
	steps,
	frames: frames.length,
	deliveredFps: frames.length / script.duration,
	launcherSha256: window?.launcherSha256,
	isolation: { verifyStore: verifyResolved, window: window?.resolved, canary },
	leftoverTemp,
	build: await buildInfo(),
};
if (!failure) {
	try {
		await writeFile(
			join(out, 'frames.ffconcat'),
			concatList(
				frames.map((frame) => ({ ...frame, file: `frames/${frame.file}` })),
				script.duration,
			),
		);
		const probe = await encode(out, 'radio.mp4', script.duration);
		results.probe = { ...probe, durationDifference: probe.duration - script.duration };
		const problems = probeProblems(probe, script.duration);
		if (problems.length) failure = new Error(`The video fails spec 2: ${problems.join('; ')}.`);
	} catch (error: unknown) {
		failure = error;
	}
}
results.error = message(failure);
await writeFile(join(out, 'results.json'), `${JSON.stringify(results, null, '\t')}\n`);
if (failure) {
	console.error(`Summon Radio stopped: ${String(results.error)}`);
	if (leftoverTemp) console.error(`Remove the leftover temp folder by hand: ${leftoverTemp}`);
	process.exit(1);
}
console.log(`Summon Radio wrote ${join(out, 'radio.mp4')} (${String(frames.length)} frames).`);
