import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { processAlive } from '../src/process-owner.ts';
import { restoreLockGroup, retireLockGroup } from '../src/retired-lock-compaction.ts';
import { proveRetiredLocks } from '../src/retired-lock-proof.ts';

test('retired lock proof accounts for the canonical lock and every hard-link alias', async () => {
	const dir = await mkdtemp(join(await realpath(tmpdir()), 'summon-lock-proof-'));
	try {
		// Use an observed exited child. Never guess an unavailable PID or terminate a live one.
		const previous = Bun.spawn([process.execPath, '-e', ''], {
			stdout: 'ignore',
			stderr: 'ignore',
		});
		expect(await previous.exited).toBe(0);
		expect(processAlive(previous.pid)).toBe(false);
		const canonical = join(dir, 'poll.lock');
		const nonce = randomUUID();
		const pending = `${canonical}.${randomUUID()}.pending`;
		const reaped = `${canonical}.${nonce}.reaped`;
		const dead = JSON.stringify({ pid: previous.pid, nonce });
		await writeFile(pending, dead);
		const interrupted = await proveRetiredLocks(canonical);
		expect(interrupted.map(({ aliases }) => aliases)).toEqual([[basename(pending)]]);

		await link(pending, canonical);
		await link(canonical, reaped);
		expect(await proveRetiredLocks(canonical)).toEqual([]);

		await unlink(canonical);
		const live = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
		await writeFile(canonical, live);
		const liveCandidate = `${canonical}.${randomUUID()}.pending`;
		await writeFile(liveCandidate, JSON.stringify({ pid: process.pid, nonce }));
		const unknown = `${canonical}.${randomUUID()}.pending`;
		await writeFile(unknown, 'malformed');
		const mismatched = `${canonical}.${randomUUID()}.reaped`;
		await writeFile(mismatched, dead);
		const retired = await proveRetiredLocks(canonical);
		expect(retired).toHaveLength(1);
		expect(retired[0]?.owner).toEqual({ pid: previous.pid, nonce });
		expect(retired[0]?.aliases).toHaveLength(2);

		await link(pending, join(dir, 'unrecognized-alias'));
		expect(await proveRetiredLocks(canonical)).toEqual([]);
		await unlink(join(dir, 'unrecognized-alias'));

		const proof = retired[0];
		if (!proof) throw new Error('Copied lock fixture is missing.');
		const backup = join(dir, '.retired-locks-v1.sqlite');
		const allow = (): Promise<void> => Promise.resolve();
		let checks = 0;
		await rejects(
			retireLockGroup(canonical, backup, proof, () => {
				checks++;
				return checks === 3 ? Promise.reject(new Error('Reaper entered')) : allow();
			}),
			/Reaper entered/,
		);
		expect(await readFile(canonical, 'utf8')).toBe(live);
		await retireLockGroup(canonical, backup, proof, allow);
		await retireLockGroup(canonical, backup, proof, allow);
		await rejects(readFile(pending), { code: 'ENOENT' });
		await rejects(readFile(reaped), { code: 'ENOENT' });
		await restoreLockGroup(canonical, backup, proof, allow);
		await restoreLockGroup(canonical, backup, proof, allow);
		const [left, right] = await Promise.all([
			lstat(pending, { bigint: true }),
			lstat(reaped, { bigint: true }),
		]);
		expect(left.ino).toBe(right.ino);
		expect(left.nlink).toBe(2n);
		expect(await readFile(pending, 'utf8')).toBe(dead);
		expect(await readFile(canonical, 'utf8')).toBe(live);
	} finally {
		await rm(dir, { recursive: true });
	}
});
