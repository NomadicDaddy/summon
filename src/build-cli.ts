import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { summonStorageLayout, version } from '../package.json';
import { cliBuildStamp, cliBundleName, cliManifestName, cliSourceDigest } from './cli-bundle.ts';
import { atomicWrite } from './mail-files.ts';
import { applicationRoot } from './runtime-paths.ts';
import { cliBuildEntry, teamBuildOptions, teamDist } from './team-build-options.ts';

/** Publish the CLI independently of the Team Window identity. Each replacement is atomic. */
export async function buildCli(): Promise<void> {
	const cliSourceSha256 = cliSourceDigest(applicationRoot);
	const options = teamBuildOptions(cliBuildEntry);
	delete options.outdir;
	const result = await Bun.build(options);
	const output = result.outputs[0];
	if (!result.success || result.outputs.length !== 1 || !output)
		throw new AggregateError(result.logs, 'CLI bundle build failed.');
	const body = await output.text();
	if (cliSourceDigest(applicationRoot) !== cliSourceSha256)
		throw new Error('Summon source changed during the CLI build. Run build:cli again.');
	const buildId = createHash('sha256')
		.update(cliSourceSha256)
		.update(body)
		.digest('hex')
		.slice(0, 10);
	const bundle = body + cliBuildStamp(buildId);
	const cliSha256 = createHash('sha256').update(bundle).digest('hex');
	await atomicWrite(resolve(teamDist, cliBundleName), bundle);
	await atomicWrite(
		resolve(teamDist, cliManifestName),
		JSON.stringify({
			version,
			storageLayout: summonStorageLayout,
			buildId,
			cliSha256,
			cliSourceSha256,
		}),
	);
}
