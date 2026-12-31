/**
 * What git says about the paths a group's `gitignore` must leave ignored (shared-core/ignores.ts),
 * asked two ways. `notIgnored` asks the checkout as it stands, as the runner itself will.
 * `notIgnoredAtHead` asks what a fresh clone of HEAD would say: HEAD's own .gitignore, read in
 * an empty scratch repository with no other exclude file, and HEAD's own files. A line on disk, or
 * a negation the checkout has dropped but HEAD still holds, is no help to a clone (Roger #85165).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { targetEnv } from './dispatched.ts';
import { runCache } from './run-cache.ts';

export interface IgnoreProblems {
	/** Paths git tracks, which no line can settle. */
	tracked: string[];
	/** Paths git does not ignore, and anything that kept git from answering. */
	unignored: string[];
}

/**
 * git, asked of `root` alone, whatever repository the caller's git environment names
 * (dispatched.ts `targetEnv`). Where git cannot name those variables, nothing is run blind: the
 * answer is a failure that says so.
 */
export function gitIn(
	root: string,
	args: string[],
	input?: string,
): { code: null | number; err: string; out: string } {
	const env = targetEnv();
	if (env === null) {
		const err = 'git could not name the variables that tie it to one repository';
		return { code: 128, err: `${err} (git rev-parse --local-env-vars failed)`, out: '' };
	}
	const run = Bun.spawnSync(['git', '-C', root, ...args], {
		env,
		stderr: 'pipe',
		stdin: input === undefined ? 'ignore' : Buffer.from(input),
		stdout: 'pipe',
		windowsHide: true,
	});
	return { code: run.exitCode, err: run.stderr.toString().trim(), out: run.stdout.toString() };
}

/** Which of `paths` git, asked in `root` with `config` first, does not ignore; null if it failed. */
function askIgnored(
	root: string,
	paths: string[],
	config: string[] = [],
): { failed: null | string; unignored: string[] } {
	const asked = gitIn(
		root,
		[...config, 'check-ignore', '--no-index', '-z', '--stdin'],
		paths.map((path) => `${path}\0`).join(''),
	);
	if (asked.code !== 0 && asked.code !== 1) {
		return {
			failed: `git could not say what it ignores (exit ${asked.code}: ${asked.err})`,
			unignored: [],
		};
	}
	const ignored = new Set(asked.out.split('\0'));
	return { failed: null, unignored: paths.filter((path) => !ignored.has(path)) };
}

/**
 * Why git does not leave `paths` ignored in the checkout at `root`: those it tracks, and the rest
 * it does not ignore, each followed by `because`. Both empty when it ignores them all.
 */
export function notIgnored(root: string, paths: string[], because = ''): IgnoreProblems {
	const literal = paths.map((path) => `:(literal)${path}`);
	const listed = gitIn(root, ['ls-files', '-z', '--', ...literal]);
	if (listed.code !== 0)
		return { tracked: [`git could not list what it tracks (${listed.err})`], unignored: [] };
	const tracked = new Set(listed.out.split('\0').filter((path) => path !== ''));
	const asked = askIgnored(
		root,
		paths.filter((path) => !tracked.has(path)),
	);
	return {
		tracked: [...tracked].map((path) => `${path} is tracked; it has to leave the index there`),
		unignored:
			asked.failed === null
				? asked.unignored.map((path) => `${path} is not ignored${because}`)
				: [asked.failed],
	};
}

/**
 * Why a fresh clone of `root`'s HEAD would not leave `paths` ignored, or null when it would: HEAD
 * holds one of them, or HEAD's .gitignore, on its own (no global or local exclude file), does not
 * ignore one. Without a commit there is no clone, and every path counts as unignored. A HEAD git
 * cannot read is never taken for an empty one: the answer names the failure, so nothing passes
 * unverified (Roger #85361).
 */
export function notIgnoredAtHead(root: string, paths: string[]): null | string {
	const named = (path: string): string => path.replace(/\/$/u, '');
	const head = headRoot(root, paths.map(named));
	if ('failed' in head)
		return `${head.failed}, so what a fresh clone's runner does is not verified`;
	const tracked = paths.filter((path) => head.held.has(named(path)));
	const asked = askHeadGitignore(
		head.text,
		paths.filter((path) => !tracked.includes(path)),
	);
	const problems = [
		...(tracked.length > 0 ? [`HEAD holds ${tracked.join(' and ')}`] : []),
		...(asked.failed === null ? [] : [asked.failed]),
		...(asked.unignored.length > 0
			? [`HEAD's .gitignore does not ignore ${asked.unignored.join(' and ')}`]
			: []),
	];
	if (problems.length === 0) return null;
	return `${problems.join('; ')}, so a fresh clone's runner refuses to start: commit the fix`;
}

/**
 * What a fresh clone of `root` gets at its root: which of `names` HEAD holds, and its .gitignore
 * text. HEAD is resolved once, and both come from that one commit, so a ref moving meanwhile cannot
 * pair one commit's paths with another's rules (Roger #85375). Git reads a .gitignore only when it
 * is a regular file, never through a link, so a link there counts as none. An unborn HEAD (no
 * commit yet) holds nothing and has no .gitignore; any other failure to read it is a failure.
 */
function headRoot(
	root: string,
	names: string[],
): { failed: string } | { held: Set<string>; text: string } {
	const head = gitIn(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
	if (head.code === 1 && head.err === '') {
		const unborn = gitIn(root, ['symbolic-ref', '--quiet', 'HEAD']);
		if (unborn.code === 0) return { held: new Set(), text: '' };
	}
	const commit = head.out.trim();
	if (head.code !== 0 || commit === '') {
		return { failed: `git could not read HEAD (exit ${head.code}: ${head.err})` };
	}
	const listing = ['ls-tree', '-z', commit, '--', ...names, '.gitignore'];
	const listed = gitIn(root, listing);
	if (listed.code !== 0) {
		return { failed: `git could not list HEAD (exit ${listed.code}: ${listed.err})` };
	}
	// Each entry is `<mode> <type> <object>\t<name>`.
	const entries = listed.out.split('\0').filter((entry) => entry.includes('\t'));
	const held = new Set(entries.map((entry) => entry.slice(entry.indexOf('\t') + 1)));
	const ignore = entries
		.map((entry) => /^(100644|100755) blob ([0-9a-f]+)\t\.gitignore$/u.exec(entry)?.[2])
		.find((blob) => blob !== undefined);
	if (ignore === undefined) return { held, text: '' };
	const read = gitIn(root, ['cat-file', 'blob', ignore]);
	if (read.code !== 0) {
		return { failed: `git could not read HEAD's .gitignore (exit ${read.code}: ${read.err})` };
	}
	return { held, text: read.out };
}

type Asked = { failed: null | string; unignored: string[] };

/**
 * Each answer below, by the .gitignore text and the paths asked. It depends on nothing else: the
 * scratch repository has no template, no exclude file and no global one. A sweep's targets mostly
 * hold the same lines, and making a repository per target was most of what this check cost. Kept
 * for one run, like every answer a sync run remembers (run-cache.ts).
 */
const headAnswers = runCache<string, Asked>();

/** Which of `paths` the .gitignore `text` leaves unignored, asked in a scratch repository. */
function askHeadGitignore(text: string, paths: string[]): Asked {
	if (paths.length === 0) return { failed: null, unignored: [] };
	const key = JSON.stringify([text, paths]);
	const known = headAnswers.get(key);
	if (known !== undefined) return known;
	const scratch = mkdtempSync(join(tmpdir(), 'smokestack-ignores-'));
	try {
		const init = gitIn(scratch, ['init', '-q', '--template=']);
		if (init.code !== 0) {
			const failed = `git could not make a scratch repository (exit ${init.code}: ${init.err})`;
			return { failed, unignored: [] };
		}
		writeFileSync(join(scratch, '.gitignore'), text);
		const none = join(scratch, '.git', 'no-excludes');
		writeFileSync(none, '');
		const asked = askIgnored(scratch, paths, ['-c', `core.excludesFile=${none}`]);
		if (asked.failed === null) headAnswers.set(key, asked);
		return asked;
	} finally {
		rmSync(scratch, { force: true, recursive: true });
	}
}
