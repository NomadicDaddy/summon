import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';

import { runtimePrerequisites } from '../src/runtime-prerequisites.ts';

const manifestSchema = z.object({
	buildBun: z.string(),
	prerequisites: z.array(
		z.object({ id: z.string(), minimumVersion: z.string(), installUrl: z.string() }),
	),
	files: z.array(
		z.object({
			path: z.string(),
			sha256: z.string().regex(/^[a-f0-9]{64}$/),
			bytes: z.number().int().nonnegative(),
		}),
	),
});

const extractZipLicense = 'app/node_modules/@electron-internal/extract-zip/LICENSE';
// Complete upstream LICENSE from the locked extract-zip 1.0.6 tarball.
const extractZipLicenseSha256 = 'edab8abb78d9c5b36944c3e00aebf6a90eb32378993f49ac8a3904007029c629';
// Bun 1.4.3's Windows bin-link executable has these bytes regardless of the command name.
const bunShimSha256 = '3575a371083c9257d492febad868169684f3fc6f2769b6b7b2b9bdab76a62146';

export async function removeInstallerBinLinks(application: string): Promise<void> {
	const root = await realpath(application);
	const modules = join(root, 'node_modules');
	if (relative(root, await realpath(modules)) !== 'node_modules')
		throw new Error('Installer node_modules directory was redirected.');
	const entry = (await readdir(modules, { withFileTypes: true })).find(
		(item) => item.name.toLowerCase() === '.bin',
	);
	if (!entry) return;
	const bin = join(modules, entry.name);
	if (!entry.isDirectory() || relative(modules, await realpath(bin)) !== entry.name)
		throw new Error('Installer bin-link directory was redirected.');
	for (const name of await readdir(bin)) await unlink(join(bin, name));
	await rmdir(bin);
}

const required = [
	'app/scripts/installed-launch.ts',
	'app/src/cli.ts',
	'app/src/cli-bundle.ts',
	'app/src/runtime-prerequisites.ts',
	'app/dist/team/build.json',
	'app/dist/team/cli.mjs',
	'app/dist/team/cli-build.json',
	'app/dist/team/main.mjs',
	'app/dist/team/preload.cjs',
	'app/dist/team/renderer.js',
	'app/THIRD-PARTY-NOTICES.md',
	extractZipLicense,
	'app/node_modules/electron/path.txt',
	'app/node_modules/electron/LICENSE',
	'app/node_modules/electron/dist/electron.exe',
	'app/node_modules/electron/dist/LICENSE',
	'app/node_modules/electron/dist/LICENSES.chromium.html',
	'app/node_modules/electron/dist/icudtl.dat',
	'app/node_modules/electron/dist/resources.pak',
	'app/node_modules/node-pty/package.json',
	'app/node_modules/node-pty/LICENSE',
];

export async function checkInstallerPayload(payload: string): Promise<number> {
	const manifest = manifestSchema.parse(
		JSON.parse(await readFile(join(payload, 'installer-build.json'), 'utf8')) as unknown,
	);
	for (const prerequisite of runtimePrerequisites)
		if (
			!manifest.prerequisites.some(
				(item) =>
					item.id === prerequisite.id &&
					item.minimumVersion === prerequisite.minimumVersion &&
					item.installUrl === prerequisite.installUrl,
			)
		)
			throw new Error(`Missing external prerequisite metadata: ${prerequisite.id}`);
	const expected = new Map<string, (typeof manifest.files)[number]>();
	for (const file of manifest.files) {
		const path = resolve(payload, file.path);
		const local = relative(payload, path);
		if (
			!local ||
			local.startsWith('..') ||
			isAbsolute(local) ||
			file.path !== local.replaceAll('\\', '/') ||
			expected.has(file.path.toLowerCase())
		)
			throw new Error(`Invalid or duplicate manifest path: ${file.path}`);
		if (file.sha256 === bunShimSha256)
			throw new Error(`Bundled Bun bin-link shim refused: ${file.path}`);
		expected.set(file.path.toLowerCase(), file);
	}
	for (const file of required)
		if (!expected.has(file.toLowerCase()))
			throw new Error(`Missing library/launch asset: ${file}`);
	if (expected.get(extractZipLicense.toLowerCase())?.sha256 !== extractZipLicenseSha256)
		throw new Error(`Expected the complete upstream license: ${extractZipLicense}`);
	const seen = new Set<string>();
	for (const entry of await readdir(payload, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		const local = relative(payload, path).replaceAll('\\', '/');
		if (entry.isSymbolicLink()) throw new Error(`Linked payload path refused: ${local}`);
		if (local.toLowerCase().split('/').includes('.bin') || /\.bunx$/i.test(local))
			throw new Error(`Bundled bin-link entry refused: ${local}`);
		if (
			local.split('/')[0]?.toLowerCase() === 'runtime' ||
			(entry.isFile() &&
				/^(?:bun|node|pwsh|powershell|claude|codex|grok|kilo)(?:\.exe|\.cmd|\.bat)?$/i.test(
					basename(local),
				))
		)
			throw new Error(`Bundled runtime/shell/CLI refused: ${local}`);
		if (!entry.isFile() || local === 'installer-build.json') continue;
		const file = expected.get(local.toLowerCase());
		if (!file) throw new Error(`Unmanifested payload file: ${local}`);
		const content = await readFile(path);
		if (
			content.length !== file.bytes ||
			createHash('sha256').update(content).digest('hex') !== file.sha256
		)
			throw new Error(`Payload mismatch: ${local}`);
		seen.add(local.toLowerCase());
	}
	if (seen.size !== expected.size) throw new Error('Manifest contains absent payload files.');
	return seen.size;
}
