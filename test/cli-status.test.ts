import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import {
	cliStatuses,
	VERSION_CHECK_FAILED,
	VERSION_CHECK_INCOMPLETE,
	VERSION_CHECK_SILENT,
} from '../src/desktop/cli-status.ts';
import { providerLabels } from '../src/desktop/provider-labels.ts';
import { diagnosticReason } from '../src/diagnostics-privacy.ts';

let directory: string;
let previousPath: string | undefined;
let previousExtensions: string | undefined;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'summon-cli-status-'));
	previousPath = process.env.PATH;
	previousExtensions = process.env.PATHEXT;
	process.env.PATH = directory;
	if (process.platform === 'win32') process.env.PATHEXT = '.CMD;.EXE';
});
afterEach(async () => {
	if (previousPath === undefined) delete process.env.PATH;
	else process.env.PATH = previousPath;
	if (previousExtensions === undefined) delete process.env.PATHEXT;
	else process.env.PATHEXT = previousExtensions;
	if (
		dirname(resolve(directory)) !== resolve(tmpdir()) ||
		!basename(directory).startsWith('summon-cli-status-')
	)
		throw new Error('Invalid fixture cleanup path.');
	await rm(directory, { recursive: true, force: true });
});

async function provider(name: string, lines: string[], code = 0): Promise<void> {
	const windows = process.platform === 'win32';
	const script = windows
		? ['@echo off', ...lines.map((line) => `echo(${line}`), `exit /b ${code}`].join('\r\n')
		: ['#!/bin/sh', ...lines.map((line) => `printf '%s\\n' '${line}'`), `exit ${code}`].join(
				'\n',
			);
	await writeFile(join(directory, name + (windows ? '.cmd' : '')), script, { mode: 0o755 });
}

test('an empty isolated PATH marks every supported provider missing', async () => {
	const result = await cliStatuses();
	expect(Object.keys(providerLabels)).toEqual(result.map((entry) => entry.provider));
	expect(result.every((entry) => entry.status === 'missing')).toBe(true);
});

test('a working CLI selects and strips the version line while other providers stay missing', async () => {
	await provider('claude', ['', 'Starting', '\u001b[32mclaude 9.9.9\u001b[0m']);
	const result = await cliStatuses();
	expect(result.find((entry) => entry.provider === 'claude')).toEqual({
		provider: 'claude',
		status: 'available',
		detail: 'claude 9.9.9',
	});
	expect(
		result
			.filter((entry) => entry.provider !== 'claude')
			.every((entry) => entry.status === 'missing'),
	).toBe(true);
});

test('a successful command without a version stays available', async () => {
	await provider('codex', ['ready']);
	expect((await cliStatuses()).find((entry) => entry.provider === 'codex')).toEqual({
		provider: 'codex',
		status: 'available',
		detail: 'Version not reported',
	});
});

test('a failed command is unavailable even when it prints a version', async () => {
	await provider('grok', ['grok 1.2.3'], 1);
	expect((await cliStatuses()).find((entry) => entry.provider === 'grok')?.status).toBe(
		'unavailable',
	);
});

/** Answers after about this many seconds, then leaves late.txt. Needs nothing from the PATH. */
async function slow(name: string, seconds: number): Promise<void> {
	const windows = process.platform === 'win32';
	const wait = windows
		? `"%SystemRoot%\\System32\\ping.exe" -n ${seconds + 1} 127.0.0.1 >nul`
		: `/bin/sleep ${seconds}`;
	const script = windows
		? ['@echo off', wait, `echo ${name} 9.9.9`, 'echo late> "%~dp0late.txt"'].join('\r\n')
		: ['#!/bin/sh', wait, `echo '${name} 9.9.9'`, 'echo late > "${0%/*}/late.txt"'].join('\n');
	await writeFile(join(directory, name + (windows ? '.cmd' : '')), script, { mode: 0o755 });
}

test('a healthy CLI that takes longer than five seconds is available', async () => {
	await slow('claude', 6);
	expect((await cliStatuses()).find((entry) => entry.provider === 'claude')).toEqual({
		provider: 'claude',
		status: 'available',
		detail: 'claude 9.9.9',
	});
	expect(await Bun.file(join(directory, 'late.txt')).exists()).toBe(true);
}, 30_000);

test('a CLI that does not answer ends at the limit, and a later check finds it', async () => {
	await slow('claude', 4);
	await provider('grok', ['grok 1.2.3'], 3);
	const began = performance.now();
	const checked = await cliStatuses(1000);
	expect(performance.now() - began).toBeLessThan(5000);
	expect(checked.find((entry) => entry.provider === 'claude')).toEqual({
		provider: 'claude',
		status: 'unavailable',
		detail: VERSION_CHECK_SILENT,
	});
	// An exit with an error is something else, and a missing CLI is neither.
	expect(checked.find((entry) => entry.provider === 'grok')?.detail).toBe(VERSION_CHECK_FAILED);
	// Neither text is lost in a diagnostics bundle, which copies only the reasons it knows.
	for (const reason of [VERSION_CHECK_SILENT, VERSION_CHECK_FAILED, VERSION_CHECK_INCOMPLETE])
		expect(diagnosticReason(reason)).toBe(reason);
	expect(checked.find((entry) => entry.provider === 'codex')?.status).toBe('missing');
	// The program was ended, not only given up: it never gets to its last line.
	await Bun.sleep(5000);
	expect(await Bun.file(join(directory, 'late.txt')).exists()).toBe(false);
	await provider('claude', ['claude 9.9.9']);
	expect((await cliStatuses()).find((entry) => entry.provider === 'claude')?.status).toBe(
		'available',
	);
}, 30_000);

test('version details are capped at 160 characters', async () => {
	await provider('kilo', ['7'.repeat(300)]);
	expect((await cliStatuses()).find((entry) => entry.provider === 'kilo')?.detail).toBe(
		'7'.repeat(160),
	);
});
