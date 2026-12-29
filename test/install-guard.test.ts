import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { engines } from '../package.json';
import { runtimePrerequisites } from '../src/runtime-prerequisites.ts';

const guard = resolve('scripts/require-bun.ts');

async function run(script: string, manager: string): Promise<{ code: number; error: string }> {
	const child = Bun.spawn({
		cmd: [process.execPath, script],
		env: { ...process.env, npm_config_user_agent: manager },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	return { code, error };
}

test('installation guard accepts Bun and rejects another package manager', async () => {
	expect(await run(guard, 'bun/1.4.2')).toEqual({ code: 0, error: '' });
	const other = await run(guard, 'npm/11.0.0');
	expect(other.code).toBe(1);
	expect(other.error).toContain('Use "bun install"');
});

test('installation guard takes its minimum from engines, not from the version we build with', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-install-guard-'));
	try {
		await mkdir(join(root, 'scripts'));
		const script = join(root, 'scripts', 'require-bun.ts');
		await cp(guard, script);
		const manifest = join(root, 'package.json');
		const allowed = { engines: { bun: `>=${Bun.version}` }, packageManager: 'bun@99.0.0' };
		await writeFile(manifest, JSON.stringify(allowed));
		expect(await run(script, 'bun/x')).toEqual({ code: 0, error: '' });
		const refused = { engines: { bun: '>=98.7.6' }, packageManager: `bun@${Bun.version}` };
		await writeFile(manifest, JSON.stringify(refused));
		const result = await run(script, 'bun/x');
		expect(result.code).toBe(1);
		expect(result.error).toContain('summon requires Bun 98.7.6 or later.');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('package, prerequisite check and documents name one minimum Bun', async () => {
	const minimum = runtimePrerequisites.find((item) => item.id === 'bun')?.minimumVersion;
	expect(engines.bun).toBe(`>=${minimum}`);
	for (const path of [
		'README.md',
		'docs/getting-started.md',
		'docs/reference/installation.md',
		'src/provider-setup.ts',
		'scripts/installer-probe.ts',
	]) {
		const text = await readFile(resolve(path), 'utf8');
		const named = [...text.matchAll(/Bun (\d+\.\d+\.\d+) or later/g)].map((match) => match[1]);
		expect({ path, named: [...new Set(named)] }).toEqual({ path, named: [minimum] });
	}
});
