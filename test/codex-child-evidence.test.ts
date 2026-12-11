import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	observeCodexChild,
	prepareCodexChildEvidence,
	readCodexChildEvidence,
} from '../src/codex-child-evidence.ts';

test('records the owned exit and effective config replacement and deletion as metadata', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-codex-exit-'));
	const priorRoot = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = root;
	const configDir = join(root, 'codex-home');
	const config = join(configDir, 'config.toml');
	const marker = join(root, 'exit');
	const nonce = crypto.randomUUID();
	const evidence = join(root, 'runtime', 'codex-test', `${nonce}.codex-child.json`);
	const contents = 'token = "fixture-only-content"';
	await mkdir(configDir);
	await writeFile(config, contents);
	const baseline = await prepareCodexChildEvidence(root, { CODEX_HOME: 'codex-home' });
	const child = Bun.spawn([
		process.execPath,
		'-e',
		`while (!(await Bun.file(${JSON.stringify(marker)}).exists())) await Bun.sleep(25); process.exitCode = 17;`,
	]);
	const finished = observeCodexChild('codex-test', nonce, child, baseline);
	const waitForSample = async (count: number) => {
		const deadline = performance.now() + 3000;
		while (performance.now() < deadline) {
			const text = await Bun.file(evidence)
				.text()
				.catch(() => '');
			if (text) {
				const data = JSON.parse(text) as { samples: { metadata: { state: string } }[] };
				if (data.samples.length >= count)
					return data.samples.map((sample) => sample.metadata.state);
			}
			await Bun.sleep(25);
		}
		throw new Error(`Config sample ${count} was not recorded`);
	};
	try {
		expect(await waitForSample(1)).toEqual(['file']);
		const replacement = join(configDir, 'replacement.toml');
		await writeFile(replacement, contents);
		await rename(replacement, config);
		expect(await waitForSample(2)).toEqual(['file', 'file']);
		await unlink(config);
		expect(await waitForSample(3)).toEqual(['file', 'file', 'missing']);
		await writeFile(marker, '');
		expect(await finished).toBe(17);
		const retained = await Bun.file(evidence).text();
		expect(retained).not.toContain(contents);
		expect(retained).not.toContain(configDir);
		const result = await readCodexChildEvidence('codex-test', nonce);
		expect(result).toMatchObject({
			nonce,
			runnerPid: process.pid,
			childPid: child.pid,
			exit: { code: 17, signal: null },
			samples: [
				{ metadata: { state: 'file' } },
				{ metadata: { state: 'file' } },
				{ metadata: { state: 'missing' } },
			],
		});
		const metadata = result?.samples[0]?.metadata;
		expect(metadata?.state === 'file' && Number.isFinite(metadata.modifiedAtMs)).toBe(true);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await finished;
		if (priorRoot === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = priorRoot;
		await rm(root, { recursive: true, force: true });
	}
}, 12000);
