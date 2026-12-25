import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { atomicWrite, missing } from './mail-files.ts';
import { applicationRoot } from './runtime-paths.ts';
import { prepareStorageLayout } from './storage-layout.ts';
import { storageRoot } from './store.ts';

/** Keep the installed teammate instructions aligned with their bundled templates. */
export async function initializeStore(): Promise<void> {
	await prepareStorageLayout();
	const root = storageRoot();
	const [joinGuide, agentInstructions] = await Promise.all([
		readFile(resolve(applicationRoot, 'templates/JOIN TEAM.md.template')),
		readFile(resolve(applicationRoot, 'templates/AGENTS.md.template')),
	]);
	// Publish the guide before replacing the instructions that point to it.
	await synchronizeInstructions(join(root, 'JOIN TEAM.md'), joinGuide);
	await synchronizeInstructions(join(root, 'AGENTS.md'), agentInstructions);
}

async function synchronizeInstructions(target: string, source: Buffer): Promise<void> {
	let existing: Buffer | undefined;
	try {
		existing = await readFile(target);
	} catch (error: unknown) {
		if (!missing(error)) throw error;
	}
	if (existing?.equals(source)) return;
	await atomicWrite(target, source.toString('utf8'));
}
