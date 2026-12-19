import { test } from 'bun:test';
import { mkdtemp, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function probeWindowsFileSymlink(createLink: typeof symlink = symlink) {
	const root = await mkdtemp(join(tmpdir(), 'summon-link-probe-'));
	const target = join(root, 'target');
	const linked = join(root, 'linked');
	try {
		await writeFile(target, '');
		try {
			await createLink(target, linked, 'file');
		} catch (error) {
			if (
				error instanceof Error &&
				'code' in error &&
				(error.code === 'EPERM' || error.code === 'EACCES')
			)
				return false;
			throw error;
		}
		await unlink(linked);
		return true;
	} finally {
		await rm(target, { force: true });
		await rmdir(root);
	}
}

const available = process.platform !== 'win32' || (await probeWindowsFileSymlink());

export function fileSymlinkTest(
	name: string,
	body: () => Promise<void>,
	timeout?: number,
	windowsOnly = false,
): void {
	const wrongPlatform = windowsOnly && process.platform !== 'win32';
	test.skipIf(!available || wrongPlatform)(
		available ? name : `${name} (Windows file-symlink permission unavailable)`,
		body,
		timeout,
	);
}
