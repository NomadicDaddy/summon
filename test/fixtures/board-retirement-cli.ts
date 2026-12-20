import { mock } from 'bun:test';
import { basename, dirname } from 'node:path';

import type { PreparedBoardFile } from '../../src/board-durable-files.ts';
import type { ProcessFacts, ProcessSnapshot } from '../../src/session-presence.ts';

const root = process.env.SUMMON_HOME;
if (!root || !basename(dirname(root)).startsWith('summon-workflow-'))
	throw new Error('A disposable Board fixture is required.');

// Only process observations are substituted. The CLI still validates actual report bytes,
// authority, backup, selection, archive and Board writes in the disposable team.
const presence = await import('../../src/session-presence.ts');
await mock.module('../../src/session-presence.ts', () => ({
	...presence,
	snapshotFor: (): ProcessSnapshot => (pids) =>
		Promise.resolve(
			new Map<number, ProcessFacts>(
				pids.map((pid) => [
					pid,
					pid === 4242
						? { name: 'electron', commandLine: 'electron fixture-launch.json' }
						: { name: 'bun', commandLine: 'bun cli.ts __session alpha', startedAt: 1 },
				]),
			),
		),
}));

if (process.argv[2] === 'stage-only') {
	const { readBoardDocument } = await import('../../src/board-document.ts');
	const { stageRetirement } = await import('../../src/board-retirement-archive.ts');
	const data = await readBoardDocument();
	const item = data.items.find(({ id }) => id === process.argv[3]);
	if (!item) throw new Error('Missing staged fixture card.');
	await stageRetirement(
		undefined,
		[item],
		data.history.filter(({ itemId }) => itemId === item.id),
	);
	process.exit(86);
}
if (process.argv[2] === 'collision') {
	const original = await import('node:crypto');
	const id = process.argv[3];
	await mock.module('node:crypto', () => ({ ...original, randomUUID: () => id }));
	const { createBoardItem } = await import('../../src/board.ts');
	try {
		await createBoardItem({ title: 'Collision' });
	} catch (error: unknown) {
		console.log(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
	process.exit(0);
}

if (process.argv[2] === 'fail-archive-barrier') {
	process.argv.splice(2, 1);
	const disk = await import('../../src/board-durable-files.ts');
	const publish = disk.publishBoardArchive;
	await mock.module('../../src/board-durable-files.ts', () => ({
		...disk,
		publishBoardArchive: async (files: PreparedBoardFile[]) => {
			const first = files[0];
			if (!first || basename(first.to) === 'state.json')
				throw new Error('The state rename was reached before the archive barrier.');
			await publish([first]);
			throw new Error('Interrupted archive publication after one durable rename.');
		},
	}));
}

const finalControl = process.argv[2];
if (finalControl === 'exit-before-final-rename' || finalControl === 'exit-after-final-rename') {
	process.argv.splice(2, 1);
	const disk = await import('../../src/board-durable-files.ts');
	const publish = disk.publishBoardState;
	await mock.module('../../src/board-durable-files.ts', () => ({
		...disk,
		publishBoardState: async (file: PreparedBoardFile) => {
			if (finalControl === 'exit-before-final-rename') process.exit(85);
			await publish(file);
			process.exit(84);
		},
	}));
}

await import('../../src/cli.ts');
