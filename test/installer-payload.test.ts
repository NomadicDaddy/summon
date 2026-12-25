import { afterAll, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	rmdir,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { checkInstallerPayload, removeInstallerBinLinks } from '../scripts/installer-payload.ts';
import { runtimePrerequisites } from '../src/runtime-prerequisites.ts';

const extractZipLicense = 'node_modules/@electron-internal/extract-zip/LICENSE';
const root = await mkdtemp(join(tmpdir(), 'summon-payload-contract-'));
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

async function fixture() {
	const payload = join(root, crypto.randomUUID());
	for (const path of [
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
		'app/node_modules/electron/path.txt',
		'app/node_modules/electron/LICENSE',
		'app/node_modules/electron/dist/electron.exe',
		'app/node_modules/electron/dist/LICENSE',
		'app/node_modules/electron/dist/LICENSES.chromium.html',
		'app/node_modules/electron/dist/icudtl.dat',
		'app/node_modules/electron/dist/resources.pak',
		'app/node_modules/node-pty/package.json',
		'app/node_modules/node-pty/LICENSE',
	]) {
		await mkdir(dirname(join(payload, path)), { recursive: true });
		await writeFile(join(payload, path), 'fixture only; never executed or distributed');
	}
	const license = join(payload, 'app', extractZipLicense);
	await mkdir(dirname(license), { recursive: true });
	await copyFile(new URL(`../${extractZipLicense}`, import.meta.url), license);
	return payload;
}

async function manifest(payload: string) {
	const files: { path: string; bytes: number; sha256: string }[] = [];
	for (const entry of await readdir(payload, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile() || entry.name === 'installer-build.json') continue;
		const path = join(entry.parentPath, entry.name);
		const content = await readFile(path);
		files.push({
			path: path.slice(payload.length + 1).replaceAll('\\', '/'),
			bytes: content.length,
			sha256: createHash('sha256').update(content).digest('hex'),
		});
	}
	await writeFile(
		join(payload, 'installer-build.json'),
		JSON.stringify({ buildBun: '1.4.3', prerequisites: runtimePrerequisites, files }),
	);
}

test('payload check retains Electron/library license assets and verifies hashes', async () => {
	const payload = await fixture();
	await manifest(payload);
	expect(await checkInstallerPayload(payload)).toBe(21);
	await writeFile(join(payload, 'app/src/cli.ts'), 'tampered');
	await rejects(checkInstallerPayload(payload), /Payload mismatch/);
});

test('the extract-zip license must be present and complete even if the manifest agrees', async () => {
	const payload = await fixture();
	const license = join(payload, 'app', extractZipLicense);
	await rm(license);
	await manifest(payload);
	await rejects(checkInstallerPayload(payload), /Missing library\/launch asset: .*extract-zip/);
	await writeFile(license, 'MIT License\n');
	await manifest(payload);
	await rejects(checkInstallerPayload(payload), /Expected the complete upstream license/);
});

test('payload check refuses a runtime even when accurately included in the manifest', async () => {
	for (const name of [
		'runtime/bun/bun.exe',
		'app/node_modules/hidden/pwsh.exe',
		'app/node.exe',
	]) {
		const payload = await fixture();
		await mkdir(dirname(join(payload, name)), { recursive: true });
		await writeFile(join(payload, name), 'forbidden runtime fixture');
		await manifest(payload);
		await rejects(checkInstallerPayload(payload), /Bundled runtime\/shell\/CLI refused/);
	}
});

test('staging removes the generated bin links and keeps the actual Electron executable', async () => {
	const payload = await fixture();
	const application = join(payload, 'app');
	const bin = join(application, 'node_modules/.bin');
	await mkdir(bin);
	await writeFile(join(bin, 'electron.exe'), 'shim fixture');
	await writeFile(join(bin, 'electron.bunx'), 'shim metadata fixture');
	await removeInstallerBinLinks(application);
	await rejects(readdir(bin), { code: 'ENOENT' });
	await manifest(payload);
	expect(await checkInstallerPayload(payload)).toBe(21);
});

test('payload check refuses an empty bin-link directory and loose shim metadata', async () => {
	const payload = await fixture();
	const bin = join(payload, 'app/node_modules/.BIN');
	await mkdir(bin);
	await manifest(payload);
	await rejects(checkInstallerPayload(payload), /Bundled bin-link entry refused/);
	await rmdir(bin);
	await writeFile(
		join(payload, 'app/node_modules/electron/launch.BUNX'),
		'shim metadata fixture',
	);
	await manifest(payload);
	await rejects(checkInstallerPayload(payload), /Bundled bin-link entry refused/);
});

test('payload check refuses the pinned Bun shim digest outside the bin-link directory', async () => {
	const payload = await fixture();
	const index = join(payload, 'installer-build.json');
	await manifest(payload);
	const original = await readFile(index, 'utf8');
	await writeFile(
		index,
		original.replace(
			/"sha256":"[a-f0-9]{64}"/,
			'"sha256":"3575a371083c9257d492febad868169684f3fc6f2769b6b7b2b9bdab76a62146"',
		),
	);
	await rejects(checkInstallerPayload(payload), /Bundled Bun bin-link shim refused/);
});

test('omitting Electron license material or adding an unmanifested file fails closed', async () => {
	const payload = await fixture();
	await rm(join(payload, 'app/node_modules/electron/dist/LICENSES.chromium.html'));
	await manifest(payload);
	await rejects(checkInstallerPayload(payload), /Missing library\/launch asset/);
	const extra = await fixture();
	await manifest(extra);
	await writeFile(join(extra, 'extra.txt'), 'unlisted');
	await rejects(checkInstallerPayload(extra), /Unmanifested payload file/);
});
