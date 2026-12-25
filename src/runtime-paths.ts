import { resolve } from 'node:path';

// Only the CLI build defines this. Source runs and the separate desktop entries keep source semantics.
declare const __SUMMON_CLI_BUNDLE__: boolean;

export const packagedCli = typeof __SUMMON_CLI_BUNDLE__ !== 'undefined' && __SUMMON_CLI_BUNDLE__;
export const applicationRoot = resolve(import.meta.dir, packagedCli ? '../..' : '..');
export const sourceDirectory = resolve(applicationRoot, 'src');
export const cliEntrypoint = resolve(
	applicationRoot,
	packagedCli ? 'scripts/installed-launch.ts' : 'src/cli.ts',
);
