import { resolve } from 'node:path';

import { cliBundleName } from './cli-bundle.ts';
import { applicationRoot, sourceDirectory } from './runtime-paths.ts';

export const teamDist = resolve(applicationRoot, 'dist/team');
export const teamEntries = [
	['main', 'node', 'esm', 'main.mjs'],
	['preload', 'node', 'cjs', 'preload.cjs'],
	['renderer', 'browser', 'esm', 'renderer.js'],
	// A classic, render-blocking script in <head>, so the colour theme applies before first paint.
	['theme-boot', 'browser', 'iife', 'theme-boot.js'],
] as const;

export const cliBuildEntry = ['cli', 'bun', 'esm', cliBundleName] as const;

export function teamBuildOptions(
	entry: (typeof teamEntries)[number] | typeof cliBuildEntry,
): Bun.BuildConfig {
	return {
		entrypoints: [
			resolve(sourceDirectory, entry[0] === 'cli' ? 'cli.ts' : `desktop/${entry[0]}.ts`),
		],
		target: entry[1],
		format: entry[2],
		outdir: teamDist,
		naming: entry[3],
		external: ['electron', 'node-pty'],
		define: {
			'process.env.NODE_ENV': JSON.stringify('production'),
			...(entry[0] === 'cli' ? { __SUMMON_CLI_BUNDLE__: 'true' } : {}),
		},
	};
}
