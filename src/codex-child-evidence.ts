import { type FSWatcher, watch } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';

import { atomicWrite, missing } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';

type CodexChild = Pick<ReturnType<typeof Bun.spawn>, 'pid' | 'exited' | 'signalCode'>;
type ConfigMetadata =
	| { state: 'file'; modifiedAtMs: number; createdAtMs: number; device: number; inode: number }
	| { state: 'missing' | 'unavailable' };
type ConfigSample = { at: string; metadata: ConfigMetadata };

const configPollMs = 1000;
const configSampleLimit = 64;
const observationLimit = 32768;
const observationNonce = z.uuid();
const metadataSchema = z.discriminatedUnion('state', [
	z.object({
		state: z.literal('file'),
		modifiedAtMs: z.number(),
		createdAtMs: z.number(),
		device: z.number(),
		inode: z.number(),
	}),
	z.object({ state: z.literal('missing') }),
	z.object({ state: z.literal('unavailable') }),
]);
const evidenceSchema = z.object({
	version: z.literal(1),
	nonce: observationNonce,
	runnerPid: z.number().int().positive(),
	childPid: z.number().int().positive(),
	startedAt: z.iso.datetime(),
	samples: z
		.array(z.object({ at: z.iso.datetime(), metadata: metadataSchema }))
		.max(configSampleLimit),
	omitted: z.number().int().nonnegative(),
	exit: z
		.object({
			at: z.iso.datetime(),
			code: z.number().int(),
			signal: z.union([z.string().max(32), z.number().int(), z.null()]),
		})
		.optional(),
});

function observationPath(slug: string, nonce: string): string {
	return join(runtimePath(slug), `${observationNonce.parse(nonce)}.codex-child.json`);
}

/** The Team Window must still compare the observation with its own launch and PTY. */
export async function readCodexChildEvidence(slug: string, nonce: string) {
	const path = observationPath(slug, nonce);
	try {
		const expected = await lstat(path);
		if (!expected.isFile() || expected.nlink !== 1 || expected.size > observationLimit) return;
		const handle = await open(path, 'r');
		try {
			const info = await handle.stat();
			if (
				info.dev !== expected.dev ||
				info.ino !== expected.ino ||
				info.size > observationLimit
			)
				return;
			const buffer = Buffer.alloc(observationLimit + 1);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			if (bytesRead === 0 || bytesRead > observationLimit) return;
			const raw: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
			const result = evidenceSchema.safeParse(raw);
			return result.success && result.data.nonce === nonce ? result.data : undefined;
		} finally {
			await handle.close();
		}
	} catch {
		// An incomplete, inaccessible, or redirected observation never proves an exit.
		return undefined;
	}
}

function effectiveConfig(cwd: string, env: NodeJS.ProcessEnv): string {
	return resolve(cwd, env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
}

async function statConfig(path: string): Promise<ConfigMetadata> {
	try {
		const info = await stat(path);
		if (!info.isFile()) return { state: 'unavailable' };
		return {
			state: 'file',
			modifiedAtMs: info.mtimeMs,
			createdAtMs: info.birthtimeMs,
			device: info.dev,
			inode: info.ino,
		};
	} catch (error: unknown) {
		return { state: missing(error) ? 'missing' : 'unavailable' };
	}
}

/** Take a baseline before spawn using the environment that will be given to Codex. */
export async function prepareCodexChildEvidence(cwd: string, env: NodeJS.ProcessEnv) {
	const config = effectiveConfig(cwd, env);
	return { config, initial: await statConfig(config) };
}

/** Observe the runner's child directly. The evidence contains metadata only. */
export async function observeCodexChild(
	slug: string,
	nonce: string,
	child: CodexChild,
	baseline: Awaited<ReturnType<typeof prepareCodexChildEvidence>>,
): Promise<number> {
	const path = observationPath(slug, nonce);
	const startedAt = new Date().toISOString();
	const samples: ConfigSample[] = [{ at: startedAt, metadata: baseline.initial }];
	let omitted = 0;
	let current = baseline.initial;
	let failureReported = false;
	const save = async (exit?: { at: string; code: number; signal: CodexChild['signalCode'] }) => {
		try {
			await atomicWrite(
				path,
				JSON.stringify({
					version: 1,
					nonce,
					runnerPid: process.pid,
					childPid: child.pid,
					startedAt,
					samples,
					omitted,
					...(exit ? { exit } : {}),
				}),
			);
			failureReported = false;
		} catch {
			if (!failureReported)
				console.error(`${slug}: Codex child evidence could not be saved.`);
			failureReported = true;
		}
	};
	const sample = async () => {
		const next = await statConfig(baseline.config);
		if (JSON.stringify(next) === JSON.stringify(current)) return false;
		current = next;
		if (samples.length === configSampleLimit) {
			samples.splice(1, 1);
			omitted++;
		}
		samples.push({ at: new Date().toISOString(), metadata: next });
		return true;
	};
	let pending = save();
	let sampling = false;
	const refresh = () => {
		if (sampling) return;
		sampling = true;
		pending = pending
			.then(async () => {
				if ((await sample()) || failureReported) await save();
			})
			.finally(() => {
				sampling = false;
			});
	};
	let watcher: FSWatcher | undefined;
	try {
		watcher = watch(dirname(baseline.config), { persistent: false }, (_event, filename) => {
			if (filename === null || filename.toLowerCase() === basename(baseline.config))
				refresh();
		});
		watcher.on('error', () => watcher?.close());
	} catch {
		// Polling also works when the directory is created after launch.
	}
	const timer = setInterval(refresh, configPollMs);
	timer.unref();
	let code: number;
	let endedAt: string;
	try {
		code = await child.exited;
		endedAt = new Date().toISOString();
	} finally {
		clearInterval(timer);
		watcher?.close();
		await pending;
	}
	await sample();
	await save({ at: endedAt, code, signal: child.signalCode });
	return code;
}
