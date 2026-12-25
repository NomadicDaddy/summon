import { expect, test } from 'bun:test';
import { lstat, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
	checkKeptScratch,
	KEEP_WARNING_MS,
	keepLine,
	keptScratchLine,
} from '../src/scratch-keep-check.ts';
import { expireScratch, SCRATCH_MAX_AGE_MS } from '../src/scratch-retention.ts';
import {
	cutoff,
	file,
	fresh,
	old,
	scratchStore,
	SLOW,
	startedAt,
	winTest,
} from './fixtures/scratch-store.ts';

const at = scratchStore();
const { scratch } = at;
const soon = new Date(cutoff + 86_400_000);

function check(owners: string[], limitMs?: number) {
	return checkKeptScratch({
		store: at.store,
		owners,
		startedAt,
		maxAgeMs: SCRATCH_MAX_AGE_MS,
		...(limitMs === undefined ? {} : { limitMs }),
	});
}

/** Every path under scratch with its size and times. */
async function snapshot(): Promise<string[]> {
	const names = await readdir(scratch(), { recursive: true });
	return Promise.all(
		names.sort().map(async (name) => {
			const { size, mtimeMs, ctimeMs } = await lstat(scratch(name));
			return `${name} ${size} ${mtimeMs} ${ctimeMs}`;
		}),
	);
}

test('listed files are sorted into expired, soon and later at the exact limits', async () => {
	const listed = {
		'due.txt': new Date(cutoff - 1000),
		'boundary.txt': new Date(cutoff),
		'last-soon.txt': new Date(cutoff + KEEP_WARNING_MS - 1000),
		'later.txt': new Date(cutoff + KEEP_WARNING_MS),
	};
	for (const [name, when] of Object.entries(listed)) await file(scratch('ada', name), when);
	const lines = Object.keys(listed).map((name) => `${scratch('ada', name)} | card 1`);
	await file(scratch('ada', 'KEEP.txt'), fresh, `\uFEFF# mine\r\n\r\n${lines.join('\r\n')}\r\n`);
	const before = await snapshot();
	const report = await check(['ada', 'bob']);
	expect(await snapshot()).toEqual(before);
	expect(report.items.map(({ path, soon, due }) => [path, soon, due])).toEqual([
		[scratch('ada', 'KEEP.txt'), 0, 0],
		[scratch('ada', 'due.txt'), 0, 1],
		[scratch('ada', 'boundary.txt'), 1, 0],
		[scratch('ada', 'last-soon.txt'), 1, 0],
		[scratch('ada', 'later.txt'), 0, 0],
	]);
	expect(report.soon).toEqual({
		files: 2,
		first: new Date(startedAt).toISOString(),
		owners: { ada: 2 },
	});
	expect(report.due).toBe(1);
	expect(report.absentLists).toEqual(['bob']);
	expect(report.problems).toEqual([]);
	const line = keepLine(report, 'details.json');
	expect(line).toBe(
		'KEEP.txt: 2 listed files expire by 2026-10-30, the first on 2026-10-23 (ada 2). Copy what is still needed out of scratch. 1 listed file is past the age limit and may go at any start. 1 member has no list. Full details: "details.json".',
	);
});

test('a recent folder with an old file inside, an old list and a shared file are all found', async () => {
	const shared = scratch('shared', 'ada', 'handoff.md');
	await file(shared, soon);
	await file(scratch('ada', 'run', 'deep', 'old.log'), soon);
	await file(scratch('ada', 'run', 'new.log'), fresh);
	const run = scratch('ada', 'run');
	await file(scratch('ada', 'KEEP.txt'), soon, `${run} | card 1\n${shared} | card 2\n`);
	await file(scratch('bob', 'KEEP.txt'), fresh, `${shared} | card 2\n`);
	const report = await check(['ada', 'bob']);
	expect(report.items.find(({ path }) => path === run)).toEqual({
		owner: 'ada',
		path: run,
		kind: 'folder',
		files: 2,
		firstExpiry: new Date(soon.getTime() + SCRATCH_MAX_AGE_MS).toISOString(),
		soon: 1,
		due: 0,
		unchecked: 0,
	});
	expect(report.items.filter(({ path }) => path === shared)).toHaveLength(2);
	// The shared file counts once.
	expect(report.soon.files).toBe(3);
	expect(report.soon.owners).toEqual({ ada: 3 });
});

test('missing, redirected and unusable lines are reported, and links are never followed', async () => {
	await file(join(at.outside, 'secret.txt'), old);
	const type = process.platform === 'win32' ? 'junction' : 'dir';
	await file(scratch('ada', 'run', 'new.log'), fresh);
	await symlink(at.outside, scratch('ada', 'linked'), type);
	await symlink(at.outside, scratch('ada', 'run', 'inner'), type);
	const paths = {
		missing: scratch('ada', 'gone.txt'),
		linked: scratch('ada', 'linked', 'secret.txt'),
		outside: join(at.outside, 'secret.txt'),
		relative: 'run',
	};
	const lines = [...Object.values(paths), scratch('ada', 'run'), scratch()];
	await file(scratch('ada', 'KEEP.txt'), fresh, lines.join('\n'));
	const report = await check(['ada']);
	expect(report.problems.map(({ path, problem }) => [path, problem])).toEqual([
		[paths.missing, 'missing'],
		[paths.linked, 'redirected'],
		[paths.outside, 'not a full path in scratch'],
		[paths.relative, 'not a full path in scratch'],
		[scratch(), 'not a full path in scratch'],
	]);
	expect(report.items.at(-1)).toMatchObject({ files: 1, unchecked: 1 });
	expect(report.due).toBe(0);
	expect(keepLine(report)).toBe(
		'KEEP.txt: 1 listed path is missing. 5 entries could not be checked. The full details could not be saved.',
	);
});

test('a redirected scratch folder is refused, and a check that runs out of time says so', async () => {
	await file(scratch('ada', 'KEEP.txt'), fresh, '');
	const late = await check(['ada'], -1);
	expect(late.incomplete).toBe(true);
	expect(keepLine(late)).toContain('ran out of time');
	const store = join(at.base, 'other');
	await file(join(store, 'note.txt'), fresh);
	await symlink(
		scratch(),
		join(store, 'scratch'),
		process.platform === 'win32' ? 'junction' : 'dir',
	);
	const report = await checkKeptScratch({
		store,
		owners: ['ada'],
		startedAt,
		maxAgeMs: SCRATCH_MAX_AGE_MS,
	});
	expect(report.refused).toBe(true);
	expect(report.items).toEqual([]);
	expect(keepLine(report)).toContain('redirected');
});

test('the line gives the local day, not the UTC day', async () => {
	const zone = process.env.TZ;
	process.env.TZ = 'America/Chicago';
	try {
		const evening = Date.parse('2026-10-27T01:00:00Z');
		await file(scratch('ada', 'KEEP.txt'), new Date(evening - SCRATCH_MAX_AGE_MS), '');
		const report = await check(['ada']);
		expect(report.soon.first).toBe('2026-10-27T01:00:00.000Z');
		expect(keepLine(report)).toContain('by 2026-10-30, the first on 2026-10-26 (ada 1)');
	} finally {
		if (zone === undefined) delete process.env.TZ;
		else process.env.TZ = zone;
	}
});

test('nothing is said when no listed file needs attention', async () => {
	expect(keepLine(await check(['ada']))).toBeUndefined();
	await file(scratch('ada', 'KEEP.txt'), fresh, '# empty\n');
	expect(keepLine(await check(['ada', 'bob']))).toBeUndefined();
});

test('an old details file that cannot be deleted is not a failed check', async () => {
	// A folder in its place refuses the delete, as a file that another program has open does.
	await mkdir(join(at.store, 'logs', 'scratch-keep-details.json', 'in-use'), { recursive: true });
	expect(await keptScratchLine(at.store, startedAt, SCRATCH_MAX_AGE_MS)).toBeUndefined();
});

winTest(
	'the check and expiry agree on which listed files are old enough',
	async () => {
		await file(scratch('ada', 'old.txt'), old);
		await file(scratch('ada', 'boundary.txt'), new Date(cutoff));
		const lines = ['old.txt', 'boundary.txt'].map((name) => scratch('ada', name));
		await writeFile(scratch('ada', 'KEEP.txt'), lines.join('\n'));
		expect((await check(['ada'])).due).toBe(1);
		expect((await expireScratch(at.store, startedAt)).removedFiles).toBe(1);
		const after = await check(['ada']);
		expect(after.problems.map(({ path }) => path)).toEqual([scratch('ada', 'old.txt')]);
		expect(after.soon.files).toBe(1);
	},
	SLOW,
);
