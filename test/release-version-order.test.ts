import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { prepareTeamSeal } from '../scripts/prepare-team-seal.ts';
import { checkReleaseCandidateVersion } from '../src/release-candidate.ts';
import {
	checkInstalledRelease,
	checkReleaseVersion,
	checkWorkingReleaseVersion,
} from '../src/release-version.ts';
import { releaseFixture } from './fixtures/release-version-fixture.ts';

const fixtures: Awaited<ReturnType<typeof releaseFixture>>[] = [];
setDefaultTimeout(30_000);
async function fixture() {
	const result = await releaseFixture({ summonStorageLayout: 1 });
	fixtures.push(result);
	return result;
}
afterEach(async () => {
	for (const item of fixtures.splice(0)) await item.dispose();
});

async function earlyBump(f: Awaited<ReturnType<typeof fixture>>) {
	await f.version('0.2.0');
	f.commit('version before the behavior change');
	await f.write('src/app.ts', 'export const value=2;\n');
	return f.commit('later behavior without another bump');
}

test('an earlier range bump cannot cover later runtime, even behind a test-only tip', async () => {
	const f = await fixture();
	const bad = await earlyBump(f);
	await rejects(checkReleaseVersion(f.root, f.base, bad), /without a version bump/u);
	await f.write('test/later.ts', 'export const testOnly = true;\n');
	await rejects(checkReleaseVersion(f.root, f.base, f.commit()), /without a version bump/u);
});

test('working runtime after an earlier bump refuses until the working version advances', async () => {
	const f = await fixture();
	await f.version('0.2.0');
	f.commit('early bump');
	await f.write('src/app.ts', 'export const value=2;\n');
	await rejects(checkWorkingReleaseVersion(f.root), /without a version bump/u);
	await f.version('0.3.0');
	expect((await checkWorkingReleaseVersion(f.root)).version).toBe('0.3.0');
});

test('installed-release comparison also refuses behavior newer than its version advance', async () => {
	const f = await fixture();
	const installed = JSON.stringify({ version: '0.1.0', revision: f.base });
	const bad = await earlyBump(f);
	await rejects(checkInstalledRelease(f.root, bad, installed), /without a version bump/u);
	await f.version('0.3.0');
	expect((await checkInstalledRelease(f.root, f.commit(), installed)).version).toBe('0.3.0');
});

test('build metadata after late runtime cannot replace a semantic version change', async () => {
	const f = await fixture();
	await earlyBump(f);
	await f.version('0.2.0+metadata');
	await rejects(checkWorkingReleaseVersion(f.root), /without a version bump/u);
	await rejects(checkReleaseVersion(f.root, f.base, f.commit()), /without a version bump/u);
});

test('a version lower than the one before it refuses, also with its own notes', async () => {
	const f = await fixture();
	await f.version('0.0.9');
	const lower = /0\.0\.9 is lower than 0\.1\.0/u;
	await rejects(checkWorkingReleaseVersion(f.root), lower);
	const candidate = f.commit();
	await rejects(checkReleaseVersion(f.root, f.base, candidate), lower);
	const installed = JSON.stringify({ version: '0.1.0', revision: f.base });
	await rejects(checkInstalledRelease(f.root, candidate, installed), lower);
	await rejects(checkReleaseCandidateVersion(f.root, f.base, candidate), lower);
});

test('a prerelease comes before its own release and not after it', async () => {
	const f = await fixture();
	await f.version('0.2.0-rc.1');
	const first = f.commit();
	expect((await checkReleaseVersion(f.root, f.base, first)).version).toBe('0.2.0-rc.1');
	await f.version('0.2.0');
	const final = f.commit();
	expect((await checkReleaseVersion(f.root, first, final)).version).toBe('0.2.0');
	await f.version('0.2.0-rc.2');
	await rejects(checkReleaseVersion(f.root, final, f.commit()), /is lower than 0\.2\.0/u);
});

test('a small bump after a lower version still refuses below a release tag', async () => {
	const f = await fixture();
	f.git('tag', 'v0.1.0');
	// Neither is a version, so neither counts as a release.
	f.git('tag', 'vnext');
	f.git('tag', 'v1.9.0_backup');
	await f.version('0.0.8');
	f.commit();
	await f.version('0.0.9');
	const candidate = f.commit();
	await rejects(
		checkReleaseCandidateVersion(f.root, candidate, candidate),
		/0\.0\.9 is lower than 0\.1\.0, which has a release tag/u,
	);
	await f.version('0.1.1');
	const next = f.commit();
	expect((await checkReleaseCandidateVersion(f.root, next, next)).version).toBe('0.1.1');
});

test('the release CLI rejects an early bump and accepts the final clean candidate', async () => {
	const f = await fixture();
	await f.linkDependencies();
	for (const name of [
		'release-candidate.ts',
		'release-changelog.ts',
		'release-version.ts',
		'release-version-git.ts',
		'executable.ts',
	])
		await copyFile(resolve(import.meta.dir, '../src', name), join(f.root, 'src', name));
	await f.write(
		'scripts/check-release-version.ts',
		await Bun.file(resolve(import.meta.dir, '../scripts/check-release-version.ts')).text(),
	);
	const run = () =>
		Bun.spawnSync(
			[process.execPath, join(f.root, 'scripts/check-release-version.ts'), '--release'],
			{
				cwd: f.root,
				windowsHide: true,
				timeout: 20_000,
			},
		);
	await earlyBump(f);
	const refused = run();
	expect(refused.exitCode).not.toBe(0);
	expect(refused.stderr.toString()).toContain('without a version bump');
	expect(f.git('rev-parse', 'refs/heads/main')).toBe(f.base);
	await f.version('0.3.0');
	const good = f.commit('final version covers the accumulated behavior');
	const accepted = run();
	expect(accepted.exitCode).toBe(0);
	expect(JSON.parse(accepted.stdout.toString())).toMatchObject({
		candidate: good,
		version: '0.3.0',
	});
	await f.write('docs/untracked.md', 'not in the release candidate\n');
	expect(run().stderr.toString()).toContain('clean working tree');
	expect(f.git('rev-parse', 'refs/heads/main')).toBe(f.base);
});

test('an integrated main release rejects prewritten notes until they are refreshed', async () => {
	const f = await fixture();
	await f.write('docs/CHANGELOG.md', `${f.notes('0.2.0')}\n${f.notes('0.1.0')}`);
	const prior = f.commit('prewrite future release notes');
	f.git('update-ref', 'refs/heads/main', prior, f.base);
	await f.version('0.2.0');
	await f.write('src/app.ts', 'export const value=2;\n');
	const candidate = f.commit('release with stale notes');
	f.git('update-ref', 'refs/heads/main', candidate, prior);
	await rejects(
		checkReleaseCandidateVersion(f.root, candidate, candidate),
		/Release notes were not updated/u,
	);
	await f.write(
		'docs/CHANGELOG.md',
		f.notes('0.2.0').replace("Changed the fixture's source behavior.", 'Fresh release notes.'),
	);
	const repaired = f.commit('refresh release notes');
	f.git('update-ref', 'refs/heads/main', repaired, candidate);
	expect((await checkReleaseCandidateVersion(f.root, repaired, repaired)).version).toBe('0.2.0');
});

test('a public release can follow explicitly unshipped internal builds', async () => {
	const f = await fixture();
	const internal = (version: string, previous: string) =>
		`## [${version}] - Internal build, unshipped, folded into 0.2.0\n\n### Fixed\n\n- Internal change.\n\n${previous}`;
	await f.version('0.1.1');
	await f.write('src/app.ts', 'export const value=2;\n');
	await f.write('docs/CHANGELOG.md', internal('0.1.1', f.notes('0.1.0')));
	f.commit('unshipped internal 0.1.1');
	await f.version('0.1.2');
	await f.write('src/app.ts', 'export const value=3;\n');
	await f.write('docs/CHANGELOG.md', internal('0.1.2', internal('0.1.1', f.notes('0.1.0'))));
	const prior = f.commit('unshipped internal 0.1.2');
	await f.version('0.2.0');
	await f.write(
		'docs/CHANGELOG.md',
		`${f.notes('0.2.0')}\n${internal('0.1.2', internal('0.1.1', f.notes('0.1.0')))}`,
	);
	const release = f.commit('public 0.2.0 release');
	const result = await checkReleaseCandidateVersion(f.root, release, release);
	expect(result.version).toBe('0.2.0');
	expect(result.baseline).toBe(f.base);
	expect((await checkReleaseVersion(f.root, prior, release)).baseline).toBe(f.base);
});

test('an unmarked internal build cannot silently become a release baseline', async () => {
	const f = await fixture();
	await f.version('0.1.1');
	await f.write('docs/CHANGELOG.md', '## [0.1.1] - internal\n\n### Fixed\n\n- Change.\n');
	const malformed = f.commit('undated version without internal marker');
	await f.version('0.2.0');
	const candidate = f.commit('next release');
	await rejects(checkReleaseVersion(f.root, malformed, candidate), /Missing dated CHANGELOG/u);
});

test('a tagged internal build cannot silently become a release baseline', async () => {
	const f = await fixture();
	await f.version('0.1.1');
	await f.write(
		'docs/CHANGELOG.md',
		`## [0.1.1] - Internal build, unshipped, folded into 0.2.0\n\n### Fixed\n\n- Internal change.\n\n${f.notes('0.1.0')}`,
	);
	const internal = f.commit('mark internal build');
	f.git('tag', 'v0.1.1', internal);
	await f.version('0.2.0');
	const candidate = f.commit('next release');
	await rejects(checkReleaseVersion(f.root, internal, candidate), /Tagged internal build/u);
});

test('seal refusal preserves the existing seal and bundle for an early range bump', async () => {
	const f = await fixture();
	const bad = await earlyBump(f);
	await f.write(
		'dist/team/build.json',
		JSON.stringify({ version: '0.2.0', revision: bad, buildId: 'fixture' }),
	);
	await f.write('dist/team/main.mjs', 'keep candidate bundle\n');
	const installedText = JSON.stringify({ version: '0.1.0', revision: f.base });
	await f.write('installed/build.json', installedText);
	await f.write('seal.json', 'keep existing seal\n');
	await rejects(
		prepareTeamSeal(f.root, join(f.root, 'installed'), join(f.root, 'seal.json')),
		/without a version bump/u,
	);
	expect(await readFile(join(f.root, 'seal.json'), 'utf8')).toBe('keep existing seal\n');
	expect(await readFile(join(f.root, 'dist/team/main.mjs'), 'utf8')).toBe(
		'keep candidate bundle\n',
	);
	expect(await readFile(join(f.root, 'installed/build.json'), 'utf8')).toBe(installedText);
});

test('a later notes repair qualifies the final candidate and its subsequent main preflight', async () => {
	const f = await fixture();
	await f.write('src/app.ts', 'export const value=2;\n');
	await f.version('0.2.0');
	await f.write('docs/CHANGELOG.md', '## [0.2.0] - 2026-10-20\n\nUncategorized notes.\n');
	const bad = f.commit('behavior and version, but malformed notes');
	await rejects(checkReleaseVersion(f.root, f.base, bad), /categorized release notes/u);
	await f.write('docs/CHANGELOG.md', f.notes('0.2.0'));
	const repaired = f.commit('repair only the release notes');
	expect((await checkReleaseVersion(f.root, f.base, repaired)).version).toBe('0.2.0');
	expect((await checkWorkingReleaseVersion(f.root)).version).toBe('0.2.0');
	f.git('update-ref', 'refs/heads/main', repaired, f.base);
	expect((await checkWorkingReleaseVersion(f.root)).reason).toBe('test/documentation-only');
});

for (const order of ['with runtime', 'after runtime']) {
	test(`a version advance ${order} still allows later test, docs and formatter changes`, async () => {
		const f = await fixture();
		await f.write('src/app.ts', 'export const value=2;\n');
		if (order === 'after runtime') f.commit('unversioned behavior');
		await f.version('0.2.0');
		f.commit('cover the new behavior');
		await f.write('test/later.ts', 'export const testOnly = true;\n');
		await f.write('README.md', 'Later documentation.\n');
		await f.write('src/app.ts', 'export const value = 2;\n');
		const tip = f.commit('only test, docs and formatting after the advance');
		expect((await checkReleaseVersion(f.root, f.base, tip)).version).toBe('0.2.0');
		expect((await checkWorkingReleaseVersion(f.root)).version).toBe('0.2.0');
	});
}
