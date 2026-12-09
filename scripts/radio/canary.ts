// The canary home for one Summon Radio run (plan r10 section 2). The window and the verify-store
// child run with their home and application-data folders inside the run's temp folder, so every
// home-relative default, including the teams base `~/.summon` (src/storage-root.ts:9), resolves
// there instead of to a real base. Anything found under the canary's .summon afterwards is exactly
// what would have been written to a real team.
import { mkdir, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { sameStoragePath } from '../../src/storage-root.ts';

/** The home and teams base a child process resolved, as it reported them. */
export interface ResolvedPaths {
	home: string;
	teamsBase: string;
}

/** Make `<temp>/home` with empty Roaming and Local folders, and return it. */
export async function makeCanaryHome(temp: string): Promise<string> {
	const home = join(temp, 'home');
	await mkdir(join(home, 'Roaming'), { recursive: true });
	await mkdir(join(home, 'Local'));
	return home;
}

/** The variables that point a child's home and application data into the canary home. */
export function canaryEnv(home: string): Record<string, string> {
	return {
		USERPROFILE: home,
		HOME: home,
		APPDATA: join(home, 'Roaming'),
		LOCALAPPDATA: join(home, 'Local'),
	};
}

/** Stop unless a child resolved its home to the canary and its teams base to the canary's .summon. */
export function assertContained(label: string, resolved: ResolvedPaths, home: string): void {
	if (
		!sameStoragePath(resolved.home, home) ||
		!sameStoragePath(resolved.teamsBase, join(home, '.summon'))
	)
		throw new Error(
			`${label} resolved home ${resolved.home} and teams base ${resolved.teamsBase}, ` +
				`not the canary home ${home}.`,
		);
}

/** Every file and folder under a root, relative and sorted; an absent root lists nothing. */
async function listTree(root: string): Promise<string[]> {
	const paths: string[] = [];
	async function walk(folder: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(folder, { withFileTypes: true });
		} catch (error: unknown) {
			if (
				folder === root &&
				error instanceof Error &&
				'code' in error &&
				error.code === 'ENOENT'
			)
				return;
			throw error;
		}
		for (const entry of entries) {
			const path = join(folder, entry.name);
			paths.push(relative(root, path) + (entry.isDirectory() ? '/' : ''));
			if (entry.isDirectory()) await walk(path);
		}
	}
	await walk(root);
	return paths.sort();
}

/** What the run left under the canary: its .summon paths, and a count of everything else. */
export async function canaryReport(
	home: string,
): Promise<{ summonWrites: string[]; otherEntries: number }> {
	const summonWrites = await listTree(join(home, '.summon'));
	const all = await listTree(home);
	const otherEntries = all.filter((path) => !path.startsWith('.summon')).length;
	return { summonWrites, otherEntries };
}
