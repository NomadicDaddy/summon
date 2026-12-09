// Launches the built Team Window through the fixed launcher against a fabricated store and
// connects to its page (plan r9 section 4, r4 constraint 6). The window's environment carries no
// SUMMON_* variable, exactly as in the spike; the store is named by main.mjs's own arguments.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Cdp, type Frame } from './cdp.ts';
import { withoutSummon } from './store-check.ts';

export const root = join(import.meta.dir, '..', '..');

export interface Launched {
	child: Bun.Subprocess;
	cdp: Cdp;
	launcherSha256: string;
}

export async function waitFor<T>(
	label: string,
	ms: number,
	probe: () => Promise<T | null>,
): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await probe();
		if (value !== null) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await Bun.sleep(100);
	}
}

export async function electronPath(): Promise<string> {
	const folder = join(root, 'node_modules', 'electron');
	const relativePath = (await readFile(join(folder, 'path.txt'), 'utf8')).trim();
	return join(folder, 'dist', relativePath);
}

export function mainPath(): string {
	return join(root, 'dist', 'team', 'main.mjs');
}

/** Bundle the TypeScript launcher to JavaScript in the run's temp folder; return its path and hash. */
async function bundleLauncher(temp: string): Promise<{ path: string; sha256: string }> {
	const built = await Bun.build({
		entrypoints: [join(import.meta.dir, 'launch-team.ts')],
		target: 'node',
		format: 'esm',
		external: ['electron'],
	});
	const output = built.outputs[0];
	if (!built.success || !output) throw new Error('The launcher did not bundle.');
	const text = await output.text();
	const path = join(temp, 'launch-team.mjs');
	await writeFile(path, text, { flag: 'wx' });
	return { path, sha256: createHash('sha256').update(text).digest('hex') };
}

export async function launchWindow(
	temp: string,
	store: string,
	logs: string,
	onFrame: (frame: Frame) => void,
): Promise<Launched> {
	const launcher = await bundleLauncher(temp);
	const receipt = join(temp, 'receipt.json');
	const child = Bun.spawn({
		cmd: [
			await electronPath(),
			launcher.path,
			mainPath(),
			store,
			process.execPath,
			join(root, 'src', 'cli.ts'),
			'--standalone-store',
			receipt,
		],
		env: withoutSummon(),
		stdout: Bun.file(join(logs, 'electron.log')),
		stderr: Bun.file(join(logs, 'electron-stderr.log')),
	});
	try {
		await waitFor('the window ready receipt', 30_000, async () =>
			(await Bun.file(receipt).exists()) ? true : null,
		);
		const portFile = join(store, 'runtime', 'team-window', 'DevToolsActivePort');
		const port = await waitFor('DevToolsActivePort', 15_000, async () =>
			(await Bun.file(portFile).exists())
				? ((await Bun.file(portFile).text()).split('\n')[0] ?? null)
				: null,
		);
		const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
			type: string;
			webSocketDebuggerUrl: string;
		}[];
		const page = list.find((target) => target.type === 'page');
		if (!page) throw new Error('The Team Window has no page target.');
		const cdp = await Cdp.connect(page.webSocketDebuggerUrl, onFrame);
		return { child, cdp, launcherSha256: launcher.sha256 };
	} catch (error: unknown) {
		child.kill();
		await child.exited;
		throw error;
	}
}
