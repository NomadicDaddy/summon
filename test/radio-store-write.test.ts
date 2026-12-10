// store-write as a real child against real temp run roots (live-steps plan r3, sections 3b and 5).
// One control passes; every refusal exits 2 with no write in the store or the outside folder.
import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canaryChildEnv, makeCanaryHome } from '../scripts/radio/canary.ts';
import { setupStore } from '../scripts/radio/engine-setup.ts';
import { parseScript } from '../scripts/radio/script.ts';
import { storeEnv } from '../scripts/radio/store-check.ts';
import { walkStore } from '../scripts/radio/store-guard.ts';

const writer = join(import.meta.dir, '..', 'scripts', 'radio', 'store-write.ts');
const spec = parseScript(
	JSON.parse(
		await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'ryan-2min.json'), 'utf8'),
	) as unknown,
).store;
const CARD = 'Say "No tasks match." on an empty search';
const POST = { do: 'post', from: 'Mara', text: 'Dex, this one is yours.', replyTo: null };
const folders: string[] = [];
const SLOW = 60_000;

afterEach(async () => {
	for (const path of folders.splice(0).reverse())
		await rm(path, { recursive: true, force: true });
});

async function temp(prefix: string): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), prefix));
	folders.push(path);
	return path;
}

/** A run root as the player makes it: a fixture store and a canary home. */
async function runRoot(parent?: string) {
	const root = parent ? join(parent, 'summon-radio-nested') : await temp('summon-radio-');
	if (parent) await mkdir(root);
	const base = await temp('summon-radio-base-');
	const store = join(root, 'team-task-mackerel');
	await setupStore(spec, store, [base]);
	const home = await makeCanaryHome(root);
	return { root, store, home, env: storeEnv(store, home) };
}

async function write(
	args: { root: string; store: string; env: Record<string, string> },
	action: object,
) {
	const child = Bun.spawn(
		[
			process.execPath,
			writer,
			'--run-root',
			args.root,
			'--store',
			args.store,
			JSON.stringify(action),
		],
		{ env: args.env, stdout: 'pipe', stderr: 'pipe' },
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

/** Expect exit 2 with the reason, and no change to any of the folders. */
async function refused(
	args: { root: string; store: string; env: Record<string, string> },
	action: object,
	reason: string,
	watched: string[],
): Promise<void> {
	const before = await Promise.all(watched.map((path) => walkStore(path)));
	const result = await write(args, action);
	expect(result.stderr).toContain(reason);
	expect(result.code).toBe(2);
	expect(await Promise.all(watched.map((path) => walkStore(path)))).toEqual(before);
}

test(
	'the control: a read, a post and a move in a run root the player made',
	async () => {
		const run = await runRoot();
		const read = JSON.parse((await write(run, { do: 'read' })).stdout) as { events: unknown[] };
		expect(read.events).toHaveLength(spec.room.length);
		const posted = await write(run, POST);
		expect(posted.code).toBe(0);
		expect((JSON.parse(posted.stdout) as { event: unknown }).event).toMatchObject({
			id: spec.room.length + 1,
			sender: { kind: 'agent', id: 'mara' },
			text: POST.text,
			replyTo: null,
		});
		const moved = await write(run, { do: 'move', card: CARD, state: 'doing' });
		expect(moved.code).toBe(0);
		const { card } = JSON.parse(moved.stdout) as {
			card: { state: string; revision: number; before: number };
		};
		expect(card.state).toBe('doing');
		expect(card.revision).toBe(card.before + 1);
	},
	SLOW,
);

test(
	'the wrong --store, or a run root outside temp or without the prefix, is refused',
	async () => {
		const run = await runRoot();
		await refused(
			{ ...run, store: join(run.root, 'team-other') },
			POST,
			'--store must be exactly',
			[run.store],
		);
		const nested = await runRoot(await temp('other-'));
		await refused(nested, POST, 'not directly inside the OS temp folder', [nested.store]);
		const unprefixed = await temp('radio-');
		const store = join(unprefixed, 'team-task-mackerel');
		await setupStore(spec, store, [await temp('summon-radio-base-')]);
		const home = await makeCanaryHome(unprefixed);
		await refused(
			{ root: unprefixed, store, env: storeEnv(store, home) },
			POST,
			'does not start with summon-radio-',
			[store],
		);
	},
	SLOW,
);

test(
	'a store or run root that is a junction is refused',
	async () => {
		const real = await runRoot();
		const linked = await temp('summon-radio-');
		await symlink(real.store, join(linked, 'team-task-mackerel'), 'junction');
		const home = await makeCanaryHome(linked);
		const store = join(linked, 'team-task-mackerel');
		await refused(
			{ root: linked, store, env: storeEnv(store, home) },
			POST,
			'the store is missing, or a link',
			[real.store],
		);
		const alias = join(tmpdir(), `summon-radio-alias-${String(Date.now())}`);
		await symlink(real.root, alias, 'junction');
		folders.push(alias);
		await refused(
			{
				root: alias,
				store: join(alias, 'team-task-mackerel'),
				env: storeEnv(join(alias, 'team-task-mackerel'), join(alias, 'home')),
			},
			POST,
			'the run root is missing, or a link',
			[real.store],
		);
	},
	SLOW,
);

test(
	'a nested junction at room/, room/archive/, board/ or board/history/ is refused',
	async () => {
		for (const folder of ['room', join('room', 'archive'), 'board', join('board', 'history')]) {
			const run = await runRoot();
			const outside = await temp('summon-radio-outside-');
			await writeFile(join(outside, 'kept.txt'), 'outside');
			const target = join(run.store, folder);
			await rm(target, { recursive: true, force: true });
			await symlink(outside, target, 'junction');
			const result = await write(run, POST);
			expect(result.stderr).toContain('is a link or junction');
			expect(result.code).toBe(2);
			expect(await walkStore(outside)).toHaveLength(1);
		}
	},
	SLOW,
);

test(
	'SUMMON_HOME unset, elsewhere or under the teams base is refused',
	async () => {
		const run = await runRoot();
		const other = await runRoot();
		const watched = [run.store, other.store];
		await refused({ ...run, env: canaryChildEnv(run.home) }, POST, 'not: none', watched);
		await refused(
			{ ...run, env: { ...run.env, SUMMON_HOME: other.store } },
			POST,
			'SUMMON_HOME does not name the store',
			watched,
		);
		const underBase = join(run.home, '.summon', 'team-task-mackerel');
		await refused(
			{ ...run, env: { ...run.env, SUMMON_HOME: underBase } },
			POST,
			'SUMMON_HOME does not name the store',
			watched,
		);
	},
	SLOW,
);

test(
	'another SUMMON_* variable in any case, or a home that is not the canary, is refused',
	async () => {
		const run = await runRoot();
		await refused({ ...run, env: { ...run.env, SUMMON_AGENT: 'dex' } }, POST, 'SUMMON_AGENT', [
			run.store,
		]);
		await refused({ ...run, env: { ...run.env, summon_agent: 'dex' } }, POST, 'summon_agent', [
			run.store,
		]);
		const elsewhere = await temp('summon-radio-home-');
		await refused(
			{ ...run, env: storeEnv(run.store, elsewhere) },
			POST,
			"not the run's canary home",
			[run.store],
		);
	},
	SLOW,
);

test(
	'a store without the fixtures, or a sender that is not a store seat, is refused',
	async () => {
		const run = await runRoot();
		await refused(run, { ...POST, from: 'Nobody' }, '"Nobody" is not a seat', [run.store]);
		await refused(run, { ...POST, from: 'operator' }, '"operator" is not a seat', [run.store]);
		await rm(join(run.store, 'room', 'events.json'));
		await refused(run, POST, 'the store has no room', [run.store]);
	},
	SLOW,
);

test(
	'text the script check forbids is refused by the child too, with nothing written',
	async () => {
		const run = await runRoot();
		const invalid = 'the action is not valid';
		for (const text of ['Ping @dex', 'Run --unhibernate dex', 'x'.repeat(2001), '   '])
			await refused(run, { ...POST, text }, invalid, [run.store]);
		await refused(run, { ...POST, from: 'Mara Lee' }, invalid, [run.store]);
		await refused(run, { do: 'move', card: '@dex', state: 'doing' }, invalid, [run.store]);
		// The control: the longest allowed text still posts.
		expect((await write(run, { ...POST, text: 'x'.repeat(2000) })).code).toBe(0);
	},
	SLOW,
);

test(
	'a move is refused, before any writer loads, while integrations/ holds a file',
	async () => {
		const run = await runRoot();
		await mkdir(join(run.store, 'integrations'));
		await writeFile(join(run.store, 'integrations', 'telegram.json'), '{}');
		await refused(
			run,
			{ do: 'move', card: CARD, state: 'doing' },
			'integrations/ absent or empty',
			[run.store],
		);
	},
	SLOW,
);

test.if(process.platform === 'win32')(
	'a run root given in 8.3 short form passes',
	async () => {
		const run = await runRoot();
		const short = Bun.spawnSync(['cmd', '/d', '/c', `for %I in (${run.root}) do @echo %~sI`])
			.stdout.toString()
			.trim();
		const store = join(short, 'team-task-mackerel');
		const result = await write(
			{ root: short, store, env: storeEnv(store, join(short, 'home')) },
			{ do: 'read' },
		);
		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);
	},
	SLOW,
);
