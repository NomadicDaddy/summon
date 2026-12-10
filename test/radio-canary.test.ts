import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	assertContained,
	canaryChildEnv,
	canaryReport,
	makeCanaryHome,
} from '../scripts/radio/canary.ts';
import { baseNames, registeredNames } from '../scripts/radio/engine-setup.ts';
import { storeEnv } from '../scripts/radio/store-check.ts';

const folders: string[] = [];

async function folder(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), 'summon-radio-canary-'));
	folders.push(path);
	return path;
}

/** Await a promise that must reject, and return its message. */
async function rejection(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error: unknown) {
		return error instanceof Error ? error.message : 'a non-Error rejection';
	}
	throw new Error('Expected a rejection.');
}

afterEach(async () => {
	for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true });
});

test('listings fail closed: only an absent base reads as empty', async () => {
	const parent = await folder();
	expect(await registeredNames([join(parent, 'absent')])).toEqual(new Set());
	const notAFolder = join(parent, 'base-file');
	await writeFile(notAFolder, 'x');
	expect(await rejection(registeredNames([notAFolder]))).toContain('Cannot list the base folder');
	expect(await rejection(baseNames([notAFolder]))).toContain('stopping before any write');
});

test("the children's environment points home and application data into the canary", async () => {
	const temp = await folder();
	const home = await makeCanaryHome(temp);
	expect(home).toBe(join(temp, 'home'));
	const before = JSON.stringify(process.env);
	const env = storeEnv(join(temp, 'team-task-mackerel'), home);
	expect(JSON.stringify(process.env)).toBe(before);
	expect(env).toMatchObject({
		USERPROFILE: home,
		HOME: home,
		APPDATA: join(home, 'Roaming'),
		LOCALAPPDATA: join(home, 'Local'),
	});
	expect(Object.keys(env).filter((key) => key.startsWith('SUMMON_'))).toEqual(['SUMMON_HOME']);
});

test('inherited variables are stripped without regard to case', () => {
	const home = join(tmpdir(), 'x', 'home');
	// A plain object keeps each spelling apart; Bun's own process.env would fold them together.
	const inherited = {
		Summon_Home: 'x',
		summon_agent: 'roger',
		UserProfile: 'real',
		AppData: 'real',
		PATH: 'kept',
	};
	const env = canaryChildEnv(home, inherited);
	const keys = Object.keys(env).map((key) => key.toUpperCase());
	expect(keys.filter((key) => key.startsWith('SUMMON_'))).toEqual([]);
	for (const name of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA'])
		expect(keys.filter((key) => key === name)).toEqual([name]);
	expect(env).toEqual({
		PATH: 'kept',
		USERPROFILE: home,
		HOME: home,
		APPDATA: join(home, 'Roaming'),
		LOCALAPPDATA: join(home, 'Local'),
	});
});

test('a child must resolve its home and teams base to the canary', () => {
	const home = join(tmpdir(), 'x', 'home');
	expect(() =>
		assertContained('probe', { home, teamsBase: join(home, '.summon') }, home),
	).not.toThrow();
	const real = { home: join(tmpdir(), 'real'), teamsBase: join(tmpdir(), 'real', '.summon') };
	expect(() => assertContained('probe', real, home)).toThrow('not the canary home');
});

test('the canary report lists every path under .summon and counts the rest', async () => {
	const home = await makeCanaryHome(await folder());
	expect(await canaryReport(home)).toEqual({ summonWrites: [], otherEntries: 2 });
	await writeFile(join(home, '.summonx'), 'not the teams base');
	expect(await canaryReport(home)).toEqual({ summonWrites: [], otherEntries: 3 });
	// An empty .summon still means something created the teams base, so it is reported.
	await mkdir(join(home, '.summon'));
	expect((await canaryReport(home)).summonWrites).toEqual(['.summon/']);
	await mkdir(join(home, '.summon', 'team-x'));
	await writeFile(join(home, '.summon', 'team-x', 'agent.json'), '{}');
	expect((await canaryReport(home)).summonWrites).toEqual([
		'.summon/',
		`${join('.summon', 'team-x')}/`,
		join('.summon', 'team-x', 'agent.json'),
	]);
});

test('a .summon file, and on Windows a .SUMMON folder, are reported too', async () => {
	const asFile = await makeCanaryHome(await folder());
	await writeFile(join(asFile, '.summon'), 'x');
	expect((await canaryReport(asFile)).summonWrites).toEqual(['.summon']);
	if (process.platform === 'win32') {
		const upper = await makeCanaryHome(await folder());
		await mkdir(join(upper, '.SUMMON', 'team-x'), { recursive: true });
		expect((await canaryReport(upper)).summonWrites).toEqual([
			'.SUMMON/',
			`${join('.SUMMON', 'team-x')}/`,
		]);
	}
});

test('an absent canary home reports nothing', async () => {
	expect(await canaryReport(join(await folder(), 'never-made'))).toEqual({
		summonWrites: [],
		otherEntries: 0,
	});
});
