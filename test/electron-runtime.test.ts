import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { dependencies } from '../package.json';
import { assertElectronRuntime } from '../src/electron-runtime.ts';

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'summon-electron-version-'));
	await mkdir(join(root, 'dist'));
	await writeFile(join(root, 'package.json'), JSON.stringify({ version: dependencies.electron }));
});
afterEach(async () => {
	if (
		dirname(root) !== resolve(tmpdir()) ||
		!basename(root).startsWith('summon-electron-version-')
	)
		throw new Error('Unexpected Electron fixture directory.');
	await rm(root, { recursive: true, force: true });
});

test('matching runtime versions accept normalized version-file whitespace and prefix', async () => {
	for (const version of [dependencies.electron, `v${dependencies.electron}\n`]) {
		await writeFile(join(root, 'dist', 'version'), version);
		await assertElectronRuntime(root);
	}
});

test('mismatch and missing runtime refuse with versions and operator repair instructions', async () => {
	for (const version of [undefined, '44.4.5']) {
		if (version) await writeFile(join(root, 'dist', 'version'), version);
		const error = await assertElectronRuntime(root).catch(String);
		expect(error).toContain(version ?? 'missing');
		expect(error).toContain(dependencies.electron);
		expect(error).toContain('Close all Summon Team Windows');
		expect(error).toContain('bun scripts/install-electron.ts');
	}
});

test('matching stale package and runtime refuse when Summon pins a different Electron', async () => {
	const staleVersion = '44.9.1';
	await writeFile(join(root, 'package.json'), JSON.stringify({ version: staleVersion }));
	await writeFile(join(root, 'dist', 'version'), staleVersion);
	const error = await assertElectronRuntime(root).catch(String);
	expect(error).toContain(
		`Installed Electron package ${staleVersion} does not match Summon's pin ${dependencies.electron}`,
	);
	expect(error).toContain('bun install --frozen-lockfile');
	expect(error).toContain('matching Summon installer');
});

async function runInstallerFixture(runtimePresent: boolean) {
	const scripts = join(root, 'scripts');
	const packageRoot = join(root, 'node_modules', 'electron');
	const systemRoot = join(root, 'windows');
	const systemDirectory = join(systemRoot, 'System32');
	await mkdir(scripts);
	await mkdir(packageRoot, { recursive: true });
	await mkdir(systemDirectory, { recursive: true });
	if (runtimePresent) await writeFile(join(systemDirectory, 'vcruntime140.dll'), '');
	await writeFile(
		join(packageRoot, 'package.json'),
		JSON.stringify({ name: 'electron', version: '44.5.0' }),
	);
	await writeFile(
		join(packageRoot, 'install.js'),
		'console.error("fixture installer ran"); process.exit(7);',
	);
	const wrapper = join(scripts, 'install-electron.ts');
	await writeFile(wrapper, await readFile(resolve('scripts/install-electron.ts'), 'utf8'));
	const child = Bun.spawn([process.execPath, wrapper], {
		env: { ...process.env, SystemRoot: systemRoot },
		stdout: 'pipe',
		stderr: 'pipe',
		stdin: 'ignore',
		windowsHide: true,
	});
	const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	return { code, error };
}

test('installer wrapper preserves child failure and reports the Windows lock recovery', async () => {
	const { code, error } = await runInstallerFixture(true);
	expect(code).toBe(7);
	expect(error).toContain('fixture installer ran');
	expect(error).toContain('Electron runtime was not installed');
	expect(error).toContain('close all Team Windows');
});

test.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
	'installer wrapper reports a missing x64 Visual C++ runtime before starting Electron',
	async () => {
		const { code, error } = await runInstallerFixture(false);
		expect(code).toBe(1);
		expect(error).toContain('Visual C++ v14 Redistributable (x64)');
		expect(error).toContain('vcruntime140.dll');
		expect(error).toContain('https://aka.ms/vc14/vc_redist.x64.exe');
		expect(error).not.toContain('fixture installer ran');
	},
);
