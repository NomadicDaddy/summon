// Runs verify-store.ts against a fabricated store and compares what Summon's readers saw with what
// engine-setup wrote (plan r9, 5Q-7). The store's tree must be unchanged across the child run.
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';

import type { StoreFiles } from './fixtures.ts';

import { assertContained, canaryEnv, type ResolvedPaths } from './canary.ts';

const verifier = join(import.meta.dir, 'verify-store.ts');

/** Paths, sizes and modification times under a folder, one line each, sorted. */
async function treeSnapshot(root: string): Promise<string> {
	const lines: string[] = [];
	const walk = async (folder: string): Promise<void> => {
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory()) {
				lines.push(`${relative(root, path)}/`);
				await walk(path);
			} else {
				const info = await stat(path);
				lines.push(`${relative(root, path)} ${String(info.size)} ${String(info.mtimeMs)}`);
			}
		}
	};
	await walk(root);
	return lines.sort().join('\n');
}

/** A copy of this process's environment without any SUMMON_* variable; this one is unchanged. */
export function withoutSummon(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env))
		if (value !== undefined && !key.startsWith('SUMMON_')) env[key] = value;
	return env;
}

/**
 * The verify-store child's environment: the canary home, and no SUMMON_* variable except
 * SUMMON_HOME for the store.
 */
export function storeEnv(store: string, home: string): Record<string, string> {
	return { ...withoutSummon(), ...canaryEnv(home), SUMMON_HOME: store };
}

interface ReaderView {
	events: StoreFiles['events'];
	seats: string[];
	resolved: ResolvedPaths;
}

/**
 * Read the store back through Summon's readers in a child under the canary home; throw on any
 * difference. Returns the home and teams base the child resolved.
 */
export async function verifyStore(
	store: string,
	built: StoreFiles,
	home: string,
): Promise<ResolvedPaths> {
	const before = await treeSnapshot(store);
	const child = Bun.spawn([process.execPath, verifier], {
		env: storeEnv(store, home),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0)
		throw new Error(
			`verify-store failed (exit ${String(code)}): ${stderr.trim().split('\n').at(-1) ?? ''}`,
		);
	if ((await treeSnapshot(store)) !== before)
		throw new Error('verify-store changed the fabricated store.');
	const seen = JSON.parse(stdout) as ReaderView;
	assertContained('verify-store', seen.resolved, home);
	if (JSON.stringify(seen.seats) !== JSON.stringify(built.seats))
		throw new Error(
			`Seats read back as ${seen.seats.join(', ')}, not ${built.seats.join(', ')}.`,
		);
	if (JSON.stringify(seen.events) !== JSON.stringify(built.events))
		throw new Error('The room history read back differs from the fixture.');
	return seen.resolved;
}
