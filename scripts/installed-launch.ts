#!/usr/bin/env -S bun --no-env-file

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isGitCheckout, verifiedCliBundle } from '../src/cli-bundle.ts';
import { runtimePrerequisites, runtimeVersionStatus } from '../src/runtime-prerequisites.ts';

const status = runtimeVersionStatus('bun', Bun.version);
if (status.status !== 'available') {
	console.error(`Summon cannot start: ${status.detail}.`);
	console.error(`Install Bun from ${runtimePrerequisites[0]?.installUrl}`);
	// A terminal opened before setup keeps its old PATH, and with it an older Bun (Morgan r4 High).
	console.error(
		'If a newer Bun is already installed, open a new terminal or start Summon from Start so it uses the updated PATH.',
	);
	process.exit(1);
}
async function launchEntry(root: string): Promise<string> {
	if (!(await isGitCheckout(root))) return verifiedCliBundle(root);
	// A checkout can run its current source while its bundle is missing or out of date.
	return verifiedCliBundle(root, true).catch(() => resolve(root, 'src/cli.ts'));
}

const root = resolve(import.meta.dir, '..');
let entry: string;
try {
	entry = await launchEntry(root);
} catch (error: unknown) {
	console.error(`Summon cannot start: ${error instanceof Error ? error.message : String(error)}`);
	console.error('Reinstall Summon to restore the matching CLI and Team Window build.');
	process.exit(1);
}
process.argv[1] = entry;
// An atomic build:cli replacement can expose the next complete bundle after verification.
await import(pathToFileURL(entry).href);
