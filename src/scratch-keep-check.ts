import type { Stats } from 'node:fs';

import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { atomicWrite } from './mail-files.ts';
import { listAgentSlugs } from './store.ts';

/** How long before its expiry a listed file is named, so several starts can warn first. */
export const KEEP_WARNING_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_LIMIT_MS = 10_000;
const LIST_LIMIT_BYTES = 1_000_000;
const STAT_BATCH = 64;

type KeepProblem = 'missing' | 'not a full path in scratch' | 'redirected' | 'unreadable';

interface KeepItem {
	owner: string;
	path: string;
	kind: 'file' | 'folder';
	files: number;
	/** The earliest time any file in this item can expire. */
	firstExpiry?: string;
	/** Files that expire within the warning period, and files already old enough at this start. */
	soon: number;
	due: number;
	/** Links inside a folder that were not followed, and entries that could not be read. */
	unchecked: number;
}

interface KeepFile {
	owner: string;
	expiresAt: number;
}

export interface KeepReport {
	/** Files last written before this can be removed by this start. */
	cutoff: string;
	warnUntil: string;
	items: KeepItem[];
	problems: { owner: string; path: string; problem: KeepProblem }[];
	absentLists: string[];
	/** Each file once, however many lists or folders name it. */
	soon: { files: number; first?: string; owners: Record<string, number> };
	due: number;
	/** Set when the time limit ended the check early: later entries were not looked at. */
	incomplete?: true;
	/** Set when scratch or a folder above it is redirected: nothing was looked at. */
	refused?: true;
}

export interface KeepCheckOptions {
	store: string;
	owners: string[];
	startedAt: number;
	maxAgeMs: number;
	limitMs?: number;
}

async function look(path: string): Promise<KeepProblem | Stats> {
	try {
		const info = await lstat(path);
		return info.isSymbolicLink() ? 'redirected' : info;
	} catch (error: unknown) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
	}
}

/** Look at every folder from `top` down to `path`, so nothing behind a link is ever read. */
async function lookInside(top: string, path: string): Promise<KeepProblem | Stats> {
	let at = top;
	let found = await look(at);
	for (const part of relative(top, path).split(sep).filter(Boolean)) {
		if (typeof found === 'string') return found;
		at = join(at, part);
		found = await look(at);
	}
	return found;
}

/**
 * Read every member's KEEP.txt and report which listed scratch files expire soon. It only reads:
 * nothing is written, touched, copied or exempted. Being old enough is not proof of removal,
 * because expiry keeps files that are in use, linked or changed.
 */
export async function checkKeptScratch(options: KeepCheckOptions): Promise<KeepReport> {
	const { store, owners, startedAt, maxAgeMs, limitMs = CHECK_LIMIT_MS } = options;
	const root = resolve(store, 'scratch');
	const deadline = performance.now() + limitMs;
	const warnUntil = startedAt + KEEP_WARNING_MS;
	const files = new Map<string, KeepFile>();
	const report: KeepReport = {
		cutoff: new Date(startedAt - maxAgeMs).toISOString(),
		warnUntil: new Date(warnUntil).toISOString(),
		items: [],
		problems: [],
		absentLists: [],
		soon: { files: 0, owners: {} },
		due: 0,
	};
	let top = root;
	while (dirname(top) !== top) top = dirname(top);
	const rootState = await lookInside(top, root);
	if (rootState === 'missing') return report;
	if (typeof rootState === 'string') return { ...report, refused: true };

	const add = (item: KeepItem, path: string, info: Stats): void => {
		const expiresAt = info.mtimeMs + maxAgeMs;
		item.files += 1;
		if (expiresAt < startedAt) item.due += 1;
		else if (expiresAt < warnUntil) item.soon += 1;
		const expiry = new Date(expiresAt).toISOString();
		if (!item.firstExpiry || expiry < item.firstExpiry) item.firstExpiry = expiry;
		const key = path.toLowerCase();
		if (!files.has(key)) files.set(key, { owner: item.owner, expiresAt });
	};
	const walk = async (item: KeepItem, folder: string): Promise<void> => {
		const names = await readdir(folder).catch(() => undefined);
		if (!names) {
			item.unchecked += 1;
			return;
		}
		for (let start = 0; start < names.length; start += STAT_BATCH) {
			if (performance.now() > deadline) {
				report.incomplete = true;
				return;
			}
			const paths = names.slice(start, start + STAT_BATCH).map((name) => join(folder, name));
			const found = await Promise.all(paths.map(look));
			for (const [index, info] of found.entries()) {
				const path = paths[index];
				if (!path || info === 'missing') continue;
				if (typeof info === 'string') item.unchecked += 1;
				else if (info.isDirectory()) await walk(item, path);
				else add(item, path, info);
			}
		}
	};
	const check = async (owner: string, path: string): Promise<void> => {
		if (performance.now() > deadline) {
			report.incomplete = true;
			return;
		}
		const inside = isAbsolute(path) ? relative(root, resolve(path)) : '';
		if (!inside || isAbsolute(inside) || inside.split(sep)[0] === '..') {
			report.problems.push({ owner, path, problem: 'not a full path in scratch' });
			return;
		}
		const target = join(root, inside);
		const info = await lookInside(root, target);
		if (typeof info === 'string') {
			report.problems.push({ owner, path, problem: info });
			return;
		}
		const kind = info.isDirectory() ? 'folder' : 'file';
		const item: KeepItem = { owner, path, kind, files: 0, soon: 0, due: 0, unchecked: 0 };
		if (kind === 'folder') await walk(item, target);
		else add(item, target, info);
		report.items.push(item);
	};

	for (const owner of owners) {
		const list = join(root, owner, 'KEEP.txt');
		const info = await lookInside(root, list);
		if (info === 'missing') {
			report.absentLists.push(owner);
			continue;
		}
		const text =
			typeof info === 'string' || !info.isFile() || info.size > LIST_LIMIT_BYTES
				? undefined
				: await readFile(list, 'utf8').catch(() => undefined);
		if (text === undefined) {
			const problem = info === 'redirected' ? 'redirected' : 'unreadable';
			report.problems.push({ owner, path: list, problem });
			continue;
		}
		const listed = text
			.replace(/^\uFEFF/, '')
			.split(/\r?\n/)
			.filter((line) => !line.trimStart().startsWith('#'))
			.map((line) => (line.split('|')[0] ?? '').trim())
			.filter(Boolean);
		// The list is a scratch file too, so it expires like the files it names.
		for (const path of new Set([list, ...listed])) await check(owner, path);
	}

	let first = Infinity;
	for (const { owner, expiresAt } of files.values()) {
		if (expiresAt < startedAt) report.due += 1;
		else if (expiresAt < warnUntil) {
			report.soon.files += 1;
			report.soon.owners[owner] = (report.soon.owners[owner] ?? 0) + 1;
			first = Math.min(first, expiresAt);
		}
	}
	if (first !== Infinity) report.soon.first = new Date(first).toISOString();
	return report;
}

/** The operator's own calendar day: a UTC day can name tomorrow for a file that goes tonight. */
function localDay(iso: string): string {
	const at = new Date(iso);
	const parts = [at.getFullYear(), at.getMonth() + 1, at.getDate()];
	return parts.map((part) => String(part).padStart(2, '0')).join('-');
}

function counted(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** What the operator sees after the expiry line: counts and member names, never private paths. */
export function keepLine(report: KeepReport, detailsPath?: string): string | undefined {
	if (report.refused)
		return 'KEEP.txt check skipped: the scratch folder or a folder above it is redirected.';
	const parts: string[] = [];
	const { files, first, owners } = report.soon;
	if (files && first) {
		const names = Object.entries(owners).map(([owner, count]) => `${owner} ${count}`);
		parts.push(
			`${counted(files, 'listed file expires', 'listed files expire')} by ${localDay(report.warnUntil)}, the first on ${localDay(first)} (${names.join(', ')}). Copy what is still needed out of scratch`,
		);
	}
	if (report.due)
		parts.push(
			`${counted(report.due, 'listed file is', 'listed files are')} past the age limit and may go at any start`,
		);
	const missing = report.problems.filter(({ problem }) => problem === 'missing').length;
	if (missing) parts.push(`${counted(missing, 'listed path is', 'listed paths are')} missing`);
	const unchecked =
		report.problems.length -
		missing +
		report.items.reduce((total, item) => total + item.unchecked, 0);
	if (unchecked) parts.push(`${counted(unchecked, 'entry', 'entries')} could not be checked`);
	if (report.incomplete)
		parts.push('the check ran out of time, so some files were not looked at');
	if (!parts.length) return undefined;
	if (report.absentLists.length)
		parts.push(`${counted(report.absentLists.length, 'member has', 'members have')} no list`);
	parts.push(
		detailsPath
			? `Full details: ${JSON.stringify(detailsPath)}`
			: 'The full details could not be saved',
	);
	return `KEEP.txt: ${parts.join('. ')}.`;
}

/** Look at the kept files before expiry runs, then say what expires soon. Never stops a start. */
export async function keptScratchLine(
	store: string,
	startedAt: number,
	maxAgeMs: number,
): Promise<string | undefined> {
	try {
		const report = await checkKeptScratch({
			store,
			owners: await listAgentSlugs(),
			startedAt,
			maxAgeMs,
		});
		const detailsPath = resolve(store, 'logs', 'scratch-keep-details.json');
		// A quiet check leaves no file: neither a new one, nor an older one that is out of date.
		// One that cannot be deleted is no reason to say the check failed.
		if (keepLine(report) === undefined) {
			await rm(detailsPath, { force: true }).catch(() => {});
			return undefined;
		}
		const saved = await atomicWrite(detailsPath, `${JSON.stringify(report)}\n`).then(
			() => true,
			() => false,
		);
		return keepLine(report, saved ? detailsPath : undefined);
	} catch {
		return 'KEEP.txt check failed, so files that are about to expire are not listed.';
	}
}
