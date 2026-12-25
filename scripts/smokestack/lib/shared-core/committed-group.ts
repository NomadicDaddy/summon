/**
 * Whether a lockless target has committed a group at a delivered commit: every file the group held
 * there is in the target's HEAD commit as one of that commit's variants. It compares what
 * wholeGroupAt compares on disk (behind-lockless.ts): the text, read as UTF-8 with CRLF taken as
 * LF so a checkout under core.autocrlf agrees with its blob, hashed with hashText, and a hook kept
 * by hand as a local chain left to its owner as there; a foreign hook is not a delivery. A write
 * records a release at once only where this holds (released-write.ts), and the reconcile promotes
 * a held one only where it does
 * (reconcile-released.ts), so a delivery copied into a checkout and discarded before it was
 * committed leaves the record naming what it named before.
 *
 * HEAD is resolved to one commit first, so every file is read from the same tree, and both reads
 * go to the target alone: git variables a hook inherited are dropped (dispatched.ts targetEnv), as
 * origin.ts's blob read drops them, and the folder must be the top of its own checkout, so git's
 * discovery never answers for an enclosing repository. A HEAD with no commit yet, one git cannot
 * read, or git that cannot be run holds nothing, and says which, so a broken repository never reads
 * as a delivery that is not committed yet.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { posix } from 'node:path';

import type { SharedCoreGroup } from './manifest.ts';
import type { Target } from './targets.ts';

import { rootKey } from './deliveries.ts';
import { READ_ONLY_GIT_FLAGS, targetEnv } from './dispatched.ts';
import { hookClaim } from './hook-claim.ts';
import { hashText } from './lock.ts';
import { deliveredAt, showAll, syncedPathsAt } from './origin.ts';

/** Held, or why not, in words for a PENDING line. */
export type Committed = { held: false; why: string } | { held: true };

/** The commit HEAD resolves to, or why there is none. */
export type Head = { commit: string } | { why: string };

/** The git reads this makes, replaceable in a test. */
export interface CommitReads {
	head: (root: string) => Head;
	/** Each path's text at `rev`, null where it holds none; throws where git cannot read it. */
	show: (root: string, rev: string, paths: string[]) => Map<string, null | string>;
}

type Asked = { code: number; out: string; said: string } | { failed: string };

/** One read of `root` alone, with no git variable a hook inherited. */
function ask(root: string, args: string[]): Asked {
	const env = targetEnv();
	if (env === null) return { failed: 'the git variables a hook passed could not be cleared' };
	try {
		const run = Bun.spawnSync(['git', ...READ_ONLY_GIT_FLAGS, '-C', root, ...args], {
			env,
			stderr: 'pipe',
			stdout: 'pipe',
			windowsHide: true,
		});
		const said = run.stderr.toString().trim().split('\n')[0] ?? '';
		// Bun's type leaves out the null a git ended by a signal gives.
		const ended: { exitCode: null | number } = run;
		return { code: ended.exitCode ?? -1, out: run.stdout.toString().trim(), said };
	} catch (err) {
		return { failed: err instanceof Error ? err.message : String(err) };
	}
}

/** Why git's answer is no answer: it could not run, or said so. */
function unread(asked: Asked): string {
	if ('failed' in asked) return `git could not be run on its HEAD (${asked.failed})`;
	return `git could not read its HEAD (${asked.said === '' ? `exit ${asked.code}` : asked.said})`;
}

function head(root: string): Head {
	const top = ask(root, ['rev-parse', '--show-toplevel']);
	if ('failed' in top || top.code !== 0) return { why: unread(top) };
	if (rootKey(top.out) !== rootKey(root)) {
		return { why: `it is not the top of its own checkout; git finds ${top.out}` };
	}
	const resolved = ask(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
	if ('failed' in resolved) return { why: unread(resolved) };
	if (resolved.code === 0) return { commit: resolved.out };
	// --quiet leaves only an unborn HEAD silent with exit 1; anything else is a failure to read it.
	if (resolved.code === 1 && resolved.said === '') return { why: 'its HEAD has no commit yet' };
	return { why: unread(resolved) };
}

const LIVE: CommitReads = { head, show: showAll };

/** Whether `target`'s HEAD commit holds every file `group` held at `commit` (header). */
export function committedGroupAt(
	group: SharedCoreGroup,
	target: Target,
	ownerRoot: string,
	commit: string,
	reads: CommitReads = LIVE,
): Committed {
	const paths = syncedPathsAt(ownerRoot, commit)?.get(group.name);
	const delivered = deliveredAt(ownerRoot, commit);
	if (!paths || paths.length === 0 || delivered === null) {
		return { held: false, why: `the owner holds no files of it at ${commit.slice(0, 8)}` };
	}
	const resolved = reads.head(target.path);
	if ('why' in resolved) return { held: false, why: resolved.why };
	const at = resolved.commit.slice(0, 8);
	let shown: Map<string, null | string>;
	try {
		shown = reads.show(target.path, resolved.commit, paths);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		return { held: false, why: `git could not read its HEAD ${at} (${reason})` };
	}
	const hook = group.hook === undefined ? null : posix.join(group.targetRoot, group.hook);
	const differs = paths.find((path) => {
		const text = shown.get(path);
		if (text === null || text === undefined) return true;
		if (path === hook && hookClaim(group, text.replaceAll('\r\n', '\n')) === 'local-chain')
			return false;
		return delivered.get(`${group.name}\n${path}`)?.has(hashText(text)) !== true;
	});
	if (differs === undefined) return { held: true };
	const why = `its HEAD ${at} has not committed every file of it`;
	return { held: false, why: `${why} (${differs} is not the delivered one)` };
}
