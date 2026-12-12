import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { copiedMailReferences } from './copied-mail-references.ts';
import { mailCompactionInputs } from './mail-compaction-inputs.ts';
import { missing } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { restoreRetainedFiles } from './retained-file-compaction.ts';
import { retainedFileDatabaseName } from './retained-files.ts';
import { restoreLockGroup, retireLockGroup } from './retired-lock-compaction.ts';
import { proveRetiredLocks } from './retired-lock-proof.ts';
import { sameStoragePath, storageRoot, teamsBaseRoot } from './storage-root.ts';
import {
	applyCopiedStoreCompaction,
	previewCopiedStoreCompaction,
} from './store-compaction-plan.ts';
import { slugFor } from './store.ts';
import { wakeCompactionInputs } from './wake-compaction-inputs.ts';

const restoreDatabase = '.retired-locks-v1.sqlite';
const runtimeLocks = [
	'checkpoint.json.lock',
	'response-watchdog.json.lock',
	'response-watchdog-errors.json.lock',
	'rest.json.lock',
	'rest-stop-request.json.lock',
	'receiver-acquire.lock',
];

async function list(path: string) {
	return readdir(path).catch((error: unknown): string[] => {
		if (missing(error)) return [];
		throw error;
	});
}

function nested(parent: string, path: string): boolean {
	const child = relative(parent, path);
	return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
}

async function hasOwnerState(root: string, owner: string): Promise<boolean> {
	for (const section of ['mailboxes', 'runtime']) {
		const path = join(root, section, owner);
		const actual = await realpath(path).catch((error: unknown) => {
			if (missing(error)) return undefined;
			throw error;
		});
		if (actual && sameStoragePath(actual, path) && (await lstat(path)).isDirectory())
			return true;
	}
	return false;
}

/** Copy only retained state. Omit credentials, providers, registrations and launch entry points. */
async function copyEvidence(source: string, destination: string) {
	const links = new Map<string, { first: string; observed: number; expected: bigint }>();
	async function copy(from: string, to: string): Promise<void> {
		const area = relative(source, from);
		if (area === join('runtime', 'team-window') || area === join('room', 'images')) return;
		const entry = await lstat(from, { bigint: true }).catch((error: unknown) => {
			if (missing(error)) return undefined;
			throw error;
		});
		if (!entry) return;
		if (entry.isDirectory() && !entry.isSymbolicLink()) {
			await mkdir(to, { recursive: true, mode: 0o700 });
			for (const name of (await list(from)).sort())
				await copy(join(from, name), join(to, name));
		} else if (entry.isFile() && !entry.isSymbolicLink() && entry.ino) {
			if (entry.nlink === 1n) await copyFile(from, to, constants.COPYFILE_EXCL);
			else {
				const key = `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
				const group = links.get(key);
				if (group) {
					await link(group.first, to);
					group.observed++;
				} else {
					await copyFile(from, to, constants.COPYFILE_EXCL);
					links.set(key, { first: to, observed: 1, expected: entry.nlink });
				}
			}
		} else throw new Error('Detached copy contains a linked or unrecognized path.');
		const end = await lstat(from, { bigint: true });
		if (
			entry.ino !== end.ino ||
			entry.dev !== end.dev ||
			entry.size !== end.size ||
			entry.mtimeNs !== end.mtimeNs ||
			entry.nlink !== end.nlink
		)
			throw new Error('Detached copy changed while it was being copied.');
	}
	for (const path of [
		'attention',
		'board',
		'mailboxes',
		'room',
		'runtime',
		'schedules',
		join('integrations', 'telegram-state'),
	]) {
		const from = join(source, path);
		const parent = dirname(from);
		if (parent !== source) {
			const checked = await realpath(parent).catch((error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			});
			if (!checked) continue;
			if (!sameStoragePath(parent, checked) || (await lstat(parent)).isSymbolicLink())
				throw new Error('Detached copy contains a linked or unrecognized path.');
		}
		await copy(from, join(destination, path));
	}
	return [...links.values()].every(({ observed, expected }) => BigInt(observed) === expected);
}

async function lockBases(root: string, owner: string) {
	const telegram = join(root, 'integrations', 'telegram-state');
	const telegramLocks = (await list(telegram))
		.filter((name) => /^\d+$/.test(name))
		.map((name) => join(telegram, name, 'poll.lock'));
	return [
		...runtimeLocks.map((name) => join(root, 'runtime', owner, name)),
		join(root, 'board', 'state.json.lock'),
		join(root, 'room', 'events.json.lock'),
		...telegramLocks,
	];
}

async function totals(directory: string, names: string[]) {
	const files = await Promise.all(
		names.map((name) =>
			lstat(join(directory, name)).catch((error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			}),
		),
	);
	return {
		files: files.filter(Boolean).length,
		bytes: files.reduce((total, info) => total + (info?.size ?? 0), 0),
	};
}

/** Rehearsal creates, converts, verifies and restores a private second copy. */
export async function rehearseStoreCompaction(sourcePath: string, owner: string) {
	operatorOnly();
	if (slugFor(owner) !== owner) throw new Error('Supply an exact owner slug.');
	const source = await realpath(sourcePath);
	const registered = await realpath(teamsBaseRoot()).catch((error: unknown) => {
		if (missing(error)) return teamsBaseRoot();
		throw error;
	});
	const selected = await realpath(storageRoot()).catch((error: unknown) => {
		if (missing(error)) return storageRoot();
		throw error;
	});
	const defaultBase = join(homedir(), '.summon');
	const installed = await realpath(defaultBase).catch((error: unknown) => {
		if (missing(error)) return defaultBase;
		throw error;
	});
	if (
		!sameStoragePath(source, sourcePath) ||
		nested(registered, source) ||
		nested(source, registered) ||
		nested(installed, source) ||
		nested(source, installed) ||
		nested(selected, source) ||
		nested(source, selected)
	)
		throw new Error(
			'Supply a detached store copy outside the selected and registered team stores. On Windows, use the full long path.',
		);
	if (!(await hasOwnerState(source, owner)))
		throw new Error(
			'Detached store copy has no mailbox or runtime directory for the selected owner.',
		);
	const root = await mkdtemp(join(await realpath(tmpdir()), 'summon-rehearsal-'));
	const originalHome = process.env.SUMMON_HOME;
	const initial = await lstat(root, { bigint: true });
	const assertOffline = async () => {
		const current = await lstat(root, { bigint: true });
		if (
			process.env.SUMMON_HOME !== root ||
			!current.isDirectory() ||
			initial.dev !== current.dev ||
			initial.ino !== current.ino
		)
			throw new Error('Rehearsal directory changed.');
	};
	try {
		const completeLinks = await copyEvidence(source, root);
		process.env.SUMMON_HOME = root;
		const refreshMail = async () => {
			const references = await copiedMailReferences(root);
			const { entries, generation, complete } = await mailCompactionInputs(
				owner,
				references,
				completeLinks,
			);
			return { ...(await previewCopiedStoreCompaction(entries, generation)), complete };
		};
		const refreshWake = async () => {
			const { entries, generation, complete } = await wakeCompactionInputs(
				owner,
				completeLinks,
			);
			return { ...(await previewCopiedStoreCompaction(entries, generation)), complete };
		};
		const report = [];
		const coverage: Partial<
			Record<
				'mail' | 'wake',
				{
					complete: boolean;
					keptByReason: Record<string, number>;
				}
			>
		> = {};
		for (const [family, refresh] of [
			['mail', refreshMail],
			['wake', refreshWake],
		] as const) {
			const plan = await refresh();
			const keptByReason: Record<string, number> = {};
			for (const row of plan.rows) {
				if (row.status === 'KEEP')
					keptByReason[row.reason] = (keptByReason[row.reason] ?? 0) + 1;
			}
			coverage[family] = { complete: plan.complete, keptByReason };
			const before = await Promise.all(
				plan.batches.map(({ directory, candidates }) =>
					totals(directory, [
						...candidates.map(({ name }) => name),
						retainedFileDatabaseName,
					]),
				),
			);
			await applyCopiedStoreCompaction(plan, refresh, assertOffline);
			for (const [index, { directory, candidates }] of plan.batches.entries()) {
				const names = [...candidates.map(({ name }) => name), retainedFileDatabaseName];
				const after = await totals(directory, names);
				await restoreRetainedFiles(directory, candidates, assertOffline);
				report.push({
					family,
					area: relative(root, directory),
					before: before[index],
					after,
					restored: candidates.length,
					kept: plan.rows.filter(
						(row) => row.status === 'KEEP' && dirname(row.path) === directory,
					).length,
				});
			}
			if (!plan.batches.length) report.push({ family, compacted: 0, kept: plan.rows.length });
		}
		if (completeLinks) {
			const backup = join(root, restoreDatabase);
			for (const canonical of await lockBases(root, owner)) {
				if (!(await list(dirname(canonical))).length) continue;
				const groups = await proveRetiredLocks(canonical);
				if (!groups.length) continue;
				const aliases = groups.flatMap((group) => group.aliases);
				const before = await totals(dirname(canonical), aliases);
				for (const group of groups)
					await retireLockGroup(canonical, backup, group, assertOffline);
				const after = await totals(dirname(canonical), aliases);
				for (const group of groups)
					await restoreLockGroup(canonical, backup, group, assertOffline);
				report.push({
					family: 'lock',
					area: relative(root, canonical),
					before,
					after,
					restored: aliases.length,
				});
			}
		}
		const lockBackup = await totals(root, [restoreDatabase]);
		return {
			detachedRehearsal: true,
			completeLinks,
			coverage: { ...coverage, lock: { complete: completeLinks } },
			lockBackup,
			report,
		};
	} finally {
		if (originalHome === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = originalHome;
		const current = await lstat(root, { bigint: true }).catch((error: unknown) => {
			if (missing(error)) return undefined;
			throw error;
		});
		if (current?.isDirectory() && current.dev === initial.dev && current.ino === initial.ino)
			await rm(root, { recursive: true });
	}
}
