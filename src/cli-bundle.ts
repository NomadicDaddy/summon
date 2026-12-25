import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

export const cliBundleName = 'cli.mjs';
export const cliManifestName = 'cli-build.json';
export const cliBuildStamp = (buildId: string): string => `\n// Summon build ${buildId}\n`;

export async function isGitCheckout(root: string): Promise<boolean> {
	try {
		await lstat(resolve(root, '.git'));
		return true;
	} catch (error: unknown) {
		if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
			return false;
		throw error;
	}
}

/** Includes the owned source tree and frozen dependency inputs, even for an edited checkout. */
export function cliSourceDigest(root: string): string {
	const paths = ['package.json', 'bun.lock'];
	for (const entry of readdirSync(resolve(root, 'src'), {
		recursive: true,
		withFileTypes: true,
	})) {
		if (entry.isDirectory()) continue;
		if (!entry.isFile()) throw new Error('Cannot verify CLI source tree containing links.');
		paths.push(relative(root, resolve(entry.parentPath, entry.name)).replaceAll(sep, '/'));
	}
	const hash = createHash('sha256');
	for (const path of paths.sort()) {
		const bytes = readFileSync(resolve(root, path));
		hash.update(`${path}\0${bytes.length}\0`);
		hash.update(bytes);
	}
	return hash.digest('hex');
}

export async function verifiedCliBundle(root: string, verifySource = false): Promise<string> {
	const directory = resolve(root, 'dist/team');
	const path = resolve(directory, cliBundleName);
	const [manifest, pkg, contents] = await Promise.all([
		readFile(resolve(directory, cliManifestName), 'utf8'),
		readFile(resolve(root, 'package.json'), 'utf8'),
		readFile(path),
	]);
	const { buildId, cliSha256, cliSourceSha256, storageLayout, version } = JSON.parse(
		manifest,
	) as {
		buildId?: unknown;
		cliSha256?: unknown;
		cliSourceSha256?: unknown;
		storageLayout?: unknown;
		version?: unknown;
	};
	const expected = JSON.parse(pkg) as { version?: unknown; summonStorageLayout?: unknown };
	if (typeof buildId !== 'string' || !/^[a-f0-9]{10}$/.test(buildId))
		throw new Error('CLI bundle does not match the installed build.');
	const stamp = Buffer.from(cliBuildStamp(buildId));
	if (
		typeof version !== 'string' ||
		version !== expected.version ||
		!Number.isSafeInteger(storageLayout) ||
		storageLayout !== expected.summonStorageLayout ||
		createHash('sha256').update(contents).digest('hex') !== cliSha256 ||
		!contents.subarray(-stamp.length).equals(stamp)
	)
		throw new Error('CLI bundle does not match the installed build.');
	if (verifySource && cliSourceDigest(root) !== cliSourceSha256)
		throw new Error('CLI bundle does not match the current checkout.');
	return path;
}
