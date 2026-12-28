// What a take keeps of a seat that wasn't Ready: only that seat's own files, without private paths.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { keepSeatEvidence, STAND_IN_FOLDER } from '../scripts/radio/seat-evidence.ts';
import { longForms } from '../scripts/radio/sessions.ts';
import { STORE_FOLDER } from '../scripts/radio/store-guard.ts';

let runRoot: string;
let out: string;
beforeEach(async () => {
	runRoot = await mkdtemp(join(tmpdir(), 'summon-radio-'));
	out = await mkdtemp(join(tmpdir(), 'summon-take-'));
});
afterEach(async () => {
	for (const folder of [runRoot, out]) await rm(folder, { recursive: true, force: true });
});

const store = (...parts: string[]): string => join(runRoot, STORE_FOLDER, ...parts);
async function put(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
}
const keep = (slugs: string[]) =>
	keepSeatEvidence({ runRoot, store: store(), out }, slugs, longForms([runRoot]));
const end = (member: string, state: string, at: string, more = {}) => ({
	member,
	state,
	at,
	...more,
});

test("keeps the failing seat's exit, phase, records and last words, and nothing of another seat", async () => {
	const entries = [
		end('dex', 'started', '2026-12-10T18:00:00.000Z'),
		end('dex', 'exited', '2026-12-10T18:00:05.000Z', { reason: 'unknown', exitCode: 1 }),
		end('mara', 'stopped', '2026-12-10T18:00:30.000Z', { reason: 'window-close' }),
		end('dex', 'stopped', '2026-12-10T18:00:31.000Z', { reason: 'window-close' }),
	];
	await put(store('logs', 'session-history.json'), JSON.stringify({ version: 1, entries }));
	const activity = { nonce: 'n', launch: { phase: 'connecting' }, cwd: store('dex'), nested: '' };
	activity.nested = JSON.stringify({ again: JSON.stringify({ path: store('dex') }) });
	await put(store('runtime', 'dex', 'activity.json'), JSON.stringify(activity));
	await put(store('runtime', 'dex', 'n.binding'), 'not a kind that is kept');
	await put(store('runtime', 'mara', 'activity.json'), '{"launch":{"phase":"startup"}}');
	const words = `exit 1\nsummon --status failed in ${runRoot.toUpperCase()}\\bin`;
	await put(join(runRoot, STAND_IN_FOLDER, 'dex', 'ended-7.txt'), words);

	expect(await keep(['dex'])).toEqual([
		{
			slug: 'dex',
			exitCode: 1,
			endReason: 'unknown',
			phase: 'connecting',
			files: ['seats/dex/runtime/activity.json', 'seats/dex/stand-in/ended-7.txt'],
			skipped: ['n.binding: not a kind that is kept'],
		},
	]);
	const kept = await Promise.all(
		['runtime/activity.json', 'stand-in/ended-7.txt'].map((file) =>
			readFile(join(out, 'seats/dex', file), 'utf8'),
		),
	);
	// JSON doubles the backslashes of a path, and Windows doesn't care about its case.
	for (const text of kept) {
		expect(text.toLowerCase()).not.toContain(runRoot.split(/[\\/]/).at(-1)?.toLowerCase());
		expect(text).toContain('<private form ');
	}
	expect(JSON.parse(kept[0] ?? '')).toMatchObject({ launch: { phase: 'connecting' } });
	expect(await Bun.file(join(out, 'seats/mara/runtime/activity.json')).exists()).toBe(false);
});

test('copies nothing through a link, nothing large, and refuses a name that is a path', async () => {
	const elsewhere = join(out, 'elsewhere');
	await put(join(elsewhere, 'secret.json'), '{"secret":true}');
	await mkdir(store('runtime'), { recursive: true });
	await symlink(elsewhere, store('runtime', 'dex'), 'junction');
	await put(join(runRoot, STAND_IN_FOLDER, 'dex', 'ended-1.txt'), 'x'.repeat(300 * 1024));
	await symlink(elsewhere, join(runRoot, STAND_IN_FOLDER, 'dex', 'linked.json'), 'junction');
	const [dex] = await keep(['dex']);
	expect(dex?.files).toEqual([]);
	expect(dex?.skipped).toEqual([
		'seats/dex/runtime: not a folder of the run root',
		'ended-1.txt: larger than 262144 bytes',
		'linked.json: not a plain file',
	]);
	expect(await Bun.file(join(out, 'seats/dex/runtime/secret.json')).exists()).toBe(false);
	const refused = await keep(['../mara']).catch(String);
	expect(refused).toContain('no valid name');
	// A seat that left nothing is still named, and a damaged record costs only itself.
	await put(store('logs', 'session-history.json'), '{"cut');
	expect(await keep(['ida'])).toEqual([{ slug: 'ida', files: [], skipped: [] }]);
});
