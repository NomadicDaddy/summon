import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { watchSharedFolder } from '../src/shared-folder-watch.ts';

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'summon-watch-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function until(ready: () => boolean): Promise<void> {
	const end = Date.now() + 5000;
	while (!ready() && Date.now() < end) await Bun.sleep(20);
}

test('listeners of one folder share one watch, and the last to leave closes it', async () => {
	const watches = spyOn(fs, 'watch');
	try {
		const first: (string | null)[] = [];
		const second: (string | null)[] = [];
		const leaveFirst = watchSharedFolder(root, (file) => first.push(file));
		const leaveSecond = watchSharedFolder(root, (file) => second.push(file));
		expect(watches).toHaveBeenCalledTimes(1);
		await writeFile(join(root, 'one.json'), '1');
		await until(() => first.includes('one.json') && second.includes('one.json'));
		expect(first).toContain('one.json');
		expect(second).toContain('one.json');
		leaveFirst();
		leaveFirst();
		await writeFile(join(root, 'two.json'), '2');
		await until(() => second.includes('two.json'));
		expect(first).not.toContain('two.json');
		expect(second).toContain('two.json');
		leaveSecond();
		watchSharedFolder(root, () => {})();
		expect(watches).toHaveBeenCalledTimes(2);
	} finally {
		watches.mockRestore();
	}
});
