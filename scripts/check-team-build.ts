import { teamBuildOptions, teamEntries } from '../src/team-build-options.ts';

// Bundled in memory: `build:team` would replace the files a running Team Window was started from.
await Promise.all(
	teamEntries.map(async (entry) => {
		const options = teamBuildOptions(entry);
		delete options.outdir;
		const result = await Bun.build(options);
		if (!result.success) throw new AggregateError(result.logs, `${entry[3]} does not bundle.`);
	}),
);
