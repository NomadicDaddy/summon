// Summon Radio, mode A: plays a script against the real Team Window and writes a 1920x1080, 24 fps
// mp4 (plan r9; docs/reference/summon-radio-engine.md). Usage:
//   bun run radio:play <script.json> <new output folder>
// Every run uses a new fabricated team in the OS temp folder, removed afterwards. This process's
// environment is never changed. Any failure stops the run with the step named.
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import type { Frame } from './cdp.ts';

import { canaryReport, makeCanaryHome, type ResolvedPaths } from './canary.ts';
import { concatList, encode, preflightTools, probeProblems, type TimedFrame } from './encode.ts';
import {
	baseNames,
	captureBases,
	makeRadioTempFolder,
	setupStore,
	standInSeatFolder,
	STORE_FOLDER,
} from './engine-setup.ts';
import { type StoreFiles } from './fixtures.ts';
import { planLive } from './live-plan.ts';
import { checkFinal, fixtureOf, type LiveRun, readBack, type ReadBack } from './live-steps.ts';
import { redactStrings } from './path-where.ts';
import { openBeforeRecording, opensBeforeRecording } from './prerecord.ts';
import { parseScript } from './script.ts';
import { keepSeatEvidence, type SeatEvidence } from './seat-evidence.ts';
import { longForms, pathForms, SeatsNotReadyError } from './sessions.ts';
import {
	checkStep,
	prepareTake,
	type StandInTake,
	startTake,
	survivorsError,
} from './stand-in-take.ts';
import { checkRoster, runStep, type StepRecord } from './steps.ts';
import { verifyStore } from './store-check.ts';
import {
	electronPath,
	failureMessage,
	type Launched,
	launchWindow,
	mainPath,
	root,
	stopTree,
} from './window.ts';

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

// Preflight: every missing tool or build stops here, before anything is created.
preflightTools();
for (const path of [mainPath(), await electronPath()])
	if (!(await Bun.file(path).exists()))
		throw new Error(`Missing ${path}; run bun run build:team.`);
if (await stat(out).catch(() => undefined)) throw new Error(`${out} already exists.`);
// Planning is pure, and a script it rejects must leave no run root behind (Morticia #92434).
const plan = planLive(script.store, script.steps);
await mkdir(join(out, 'frames'), { recursive: true });

const bases = captureBases();
const before = await baseNames(bases);
const temp = await makeRadioTempFolder('summon-radio-');
// results.json holds no form of the run root or home (r5.3). The long forms need nothing to run;
// the 8.3 forms are added first thing inside the try, so a pwsh failure still removes the run
// root (Roger #92423).
let privateForms = longForms([temp, homedir()]);
// How the run root is named in output: exact for recovery, without the user's name.
const tempLabel = join('%TEMP%', basename(temp));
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
let built: StoreFiles | undefined;
let run: LiveRun | undefined;
let readback: ReadBack | undefined;
let take: StandInTake | undefined;
let failedSeats: SeatEvidence[] | undefined;

function onFrame(frame: Frame): void {
	if (!recordingStart) return;
	const file = `frame-${String(frames.length).padStart(5, '0')}.jpg`;
	frames.push({ file, at: frame.at - recordingStart });
	writes.push(Bun.write(join(out, 'frames', file), Buffer.from(frame.data, 'base64')));
}

try {
	privateForms = pathForms([temp, homedir()]);
	built = await setupStore(script.store, store, bases, script.sessions);
	const home = await makeCanaryHome(temp);
	const standIn =
		script.sessions === 'stand-in'
			? { runRoot: temp, seatFolder: standInSeatFolder(store) }
			: undefined;
	verifyResolved = await verifyStore(store, built, home, standIn);
	run = { runRoot: temp, store, home };
	if (standIn) take = await prepareTake(script, temp);
	window = await launchWindow(temp, store, home, out, onFrame, take?.prepare);
	const { cdp } = window;
	const metrics = (await cdp.send('Page.getLayoutMetrics')) as {
		cssVisualViewport: { clientWidth: number; clientHeight: number };
	};
	const { clientWidth, clientHeight } = metrics.cssVisualViewport;
	if (clientWidth !== 1920 || clientHeight !== 1080)
		throw new Error(
			`The page is ${String(clientWidth)}x${String(clientHeight)}, not 1920x1080.`,
		);
	await checkRoster(cdp, built.seats, 10_000, script.sessions);
	if (take) await startTake(cdp, take, window.env);
	const live = run;
	// A take that opens the Room first does so before recording, once its status settles (r5.6).
	const [first] = script.steps;
	let early: StepRecord | undefined;
	if (take && first && opensBeforeRecording(script)) {
		early = await openBeforeRecording(cdp, first, { run: live, expected: plan.steps[0] });
		await checkStep(cdp, take, 'step 0 (open)');
	}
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
		if (index === 0 && early) {
			steps.push(early);
			continue;
		}
		const wait = step.at - clock();
		if (wait > 0) await Bun.sleep(wait * 1000);
		const expected = plan.steps[index];
		const record = await runStep(cdp, step, index, clock(), clock, { run: live, expected });
		steps.push(record);
		if (take) await checkStep(cdp, take, `step ${String(index)} (${step.do})`);
		const next = script.steps[index + 1]?.at ?? script.duration;
		if (record.finishedAt !== undefined && record.finishedAt > next)
			throw new Error(
				`step ${String(index)} (${step.do}): its write and checks ended at ` +
					`${record.finishedAt.toFixed(2)} s, after the next step at ${String(next)} s.`,
			);
	}
	const remaining = script.duration - clock();
	if (remaining > 0) await Bun.sleep(remaining * 1000);
	await cdp.send('Page.stopScreencast');
	await checkRoster(cdp, built.seats, 0, script.sessions);
} catch (error: unknown) {
	failure = error;
} finally {
	window?.cdp.close();
	if (window)
		await stopTree(window.child).catch((error: unknown) => {
			// An earlier failure stays the reported one; the stop failure is still shown.
			if (failure) console.error(`Summon Radio: ${failureMessage(error)}`);
			failure ??= error;
		});
	await Promise.all(writes);
	// A stand-in still running holds its exe, so the run root stays and the run fails naming it
	// (stand-in plan r4: stopTree, then this check, then the removal).
	const survivors = take ? survivorsError(temp) : undefined;
	if (survivors) {
		failure ??= survivors;
		leftoverTemp = tempLabel;
	}
	// The window has stopped and the run root still stands: keep what explains a seat that wasn't
	// Ready. Trouble here never hides why the take failed.
	if (failure instanceof SeatsNotReadyError)
		failedSeats = await keepSeatEvidence(
			{ runRoot: temp, store, out },
			failure.slugs,
			privateForms,
		).catch((error: unknown) => {
			console.error(`Summon Radio: ${failureMessage(error)}`);
			return undefined;
		});
	// The final readback (live-steps plan r3 section 4), after the window has stopped and before
	// the canary report and removal; it runs after a failed step too, so the result shows the store.
	if (run && built) {
		const fixture = fixtureOf(built.files);
		readback = await readBack(run)
			.then((read) => {
				checkFinal(read, fixture.events, fixture.cardIds, plan);
				return read;
			})
			.catch((error: unknown) => {
				failure ??= error;
				return undefined;
			});
	}
	// Read before the temp folder goes: anything under the canary's .summon would have hit a real base.
	canary = await canaryReport(join(temp, 'home')).catch((error: unknown) => {
		failure ??= error;
		return undefined;
	});
	// A file still held open (EBUSY on Windows) must not lose the result: record it and go on.
	if (!survivors)
		await rm(temp, { recursive: true, force: true }).catch((error: unknown) => {
			leftoverTemp = tempLabel;
			const reason = `Could not remove the run's temp folder ${tempLabel}; remove it by hand.`;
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
	readback: readback && {
		events: readback.events.length,
		cards: readback.cards.map(({ title, state }) => ({ title, state })),
		integrations: readback.integrations,
	},
	sessions: script.sessions,
	standIn: take && {
		sha256: take.standIns.sha256,
		configSha256: take.standIns.configSha256,
		...take.record,
	},
	failedSeats,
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
results.error = failureMessage(failure);
const written = redactStrings(results, privateForms) as Record<string, unknown>;
await writeFile(join(out, 'results.json'), `${JSON.stringify(written, null, '\t')}\n`);
if (failure) {
	console.error(`Summon Radio stopped: ${String(written.error)}`);
	// %TEMP%\summon-radio-…: exact enough to find and remove, without the user's name.
	if (leftoverTemp) console.error(`Remove the leftover temp folder by hand: ${leftoverTemp}`);
	process.exit(1);
}
console.log(`Summon Radio wrote ${join(out, 'radio.mp4')} (${String(frames.length)} frames).`);
