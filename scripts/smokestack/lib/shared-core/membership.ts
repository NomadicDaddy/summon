/**
 * Which groups a repository declares it takes, read from its COMMITTED lock.
 *
 * A declared group (manifest `targets.model: "declared"`) reaches exactly the repositories whose
 * tracked smokestack.lock names it: `"<group>": {}` declares it before its first delivery, and a
 * delivered group holds its files. The declaration is the repository's own reviewed commit, which
 * is why it replaced the owner's gitignored rosters (opt-in-membership-in-the-lock).
 *
 * The answer comes from the blob at HEAD: a half-written or uncommitted edit must not move
 * membership before it is reviewed (Roger 5Q-3, Morticia D-1). A lock that is untracked, does not
 * parse at HEAD, or has uncommitted changes to WHICH groups it declares is reported by name, never
 * taken for "declares nothing", because silently dropping a repository from every group is the
 * hazard the rosters' presence check used to guard, in reverse.
 *
 * An uncommitted change that leaves the declared groups as HEAD has them moves no membership, so
 * it reads as HEAD's answer. That is the state every write leaves behind: it rewrites the entries,
 * never the set, and the lock stays uncommitted, a pending delivery, until the repository's gate
 * commits it (deliveries.ts). The lock check still judges those entries.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { join } from 'node:path';

import { ReadError } from './dispatched.ts';
import { LOCK_FILE, lockTextIn, parseLock, PREVIOUS_LOCK_FILE } from './lock.ts';

export type Membership =
	| { groups: ReadonlySet<string>; kind: 'declared' }
	| { kind: 'no-lock' }
	| { kind: 'unreadable'; reason: string };

function git(root: string, args: string[]): { code: null | number; ok: boolean; out: string } {
	const result = Bun.spawnSync(['git', '-C', root, ...args], {
		stderr: 'pipe',
		stdout: 'pipe',
		windowsHide: true,
	});
	return { code: result.exitCode, ok: result.success, out: result.stdout.toString() };
}

/**
 * The bytes of each blob `wanted` names (a null names none), from one `cat-file --batch` and none
 * when nothing is wanted. Cut by the size each header states, never as text, so a lock holding
 * multi-byte characters reads whole. Null when git fails, answers short, or answers anything but a
 * blob: git listed each of these, so one it cannot read is unreadable, never absent.
 */
function blobs(root: string, wanted: readonly (null | string)[]): Map<string, Buffer> | null {
	const shas = [...new Set(wanted)].filter((sha) => sha !== null);
	if (shas.length === 0) return new Map();
	const result = Bun.spawnSync(['git', '-C', root, 'cat-file', '--batch'], {
		stderr: 'pipe',
		stdin: Buffer.from(shas.map((sha) => `${sha}\n`).join('')),
		stdout: 'pipe',
		windowsHide: true,
	});
	if (!result.success) return null;
	const out = result.stdout;
	const found = new Map<string, Buffer>();
	let at = 0;
	for (const sha of shas) {
		const end = out.indexOf(0x0a, at);
		if (end === -1) return null;
		const [name, type, size] = out.subarray(at, end).toString().split(' ');
		const length = Number(size);
		at = end + 1;
		if (name !== sha || type !== 'blob' || !Number.isSafeInteger(length)) return null;
		if (at + length > out.length) return null;
		found.set(sha, out.subarray(at, at + length));
		at += length + 1;
	}
	return found;
}

/**
 * Whether HEAD is proven unborn: a symbolic HEAD naming a branch that no ref exists for. Asked only
 * after `ls-tree HEAD` failed, so a readable repository starts no extra git process. A missing or
 * corrupt commit or tree still resolves its branch, and a broken ref, a detached HEAD or a git
 * failure gives no branch name, so each of those is unreadable, never empty (Morticia #111549).
 * The match is exact: for-each-ref also lists refs under the branch's name as a folder. Only the
 * line ending is cut, since a branch name may end in other whitespace (U+00A0; Roger #111614).
 * for-each-ref also skips a ref it calls broken, such as one of all zeros, so the branch must
 * also fail to verify with exit 1, git's "no such ref"; any other exit is unreadable (Morticia
 * #111617).
 */
function unbornHead(root: string): boolean {
	const target = git(root, ['symbolic-ref', '-q', 'HEAD']);
	const branch = target.out.replace(/\r?\n$/, '');
	if (!target.ok || branch === '') return false;
	const refs = git(root, ['for-each-ref', '--format=%(refname)', branch]);
	if (!refs.ok || refs.out.split('\n').includes(branch)) return false;
	return git(root, ['rev-parse', '--verify', '--quiet', branch]).code === 1;
}

/**
 * The groups `root`'s committed lock declares, or why that cannot be trusted. `optIn` names the
 * declared groups the answer is for: an uncommitted change is judged only by whether it changes
 * which of those the lock declares, since a write also adds the discovered groups it delivers.
 */
export function committedMembership(root: string, optIn: ReadonlySet<string>): Membership {
	const unreadable = (reason: string): Membership => ({ kind: 'unreadable', reason });
	const paths = [LOCK_FILE, PREVIOUS_LOCK_FILE];
	// Git's view of both lock paths, not the disk's: a tracked lock deleted on disk, or deleted and
	// staged, is a change to membership, never "no lock" (Roger 5Q-3a).
	const listed = git(root, ['ls-files', '--stage', '--', ...paths]);
	if (!listed.ok) return unreadable(`git could not list the lock in ${root}`);
	const index = new Map<string, string>();
	for (const line of listed.out.split('\n').filter((entry) => entry !== '')) {
		const [meta = '', path = ''] = line.split('\t');
		if (meta.split(' ')[2] !== '0') return unreadable(`${path} has an unresolved merge`);
		index.set(path, meta);
	}
	// HEAD's entries at both paths: anything there counts, whatever its type. An unborn HEAD lists
	// nothing, so ls-tree's failure there is the empty answer; any other failure leaves HEAD unread.
	const tree = git(root, ['ls-tree', 'HEAD', '--', ...paths]);
	if (!tree.ok && !unbornHead(root)) return unreadable(`git could not list HEAD in ${root}`);
	const head = new Map<string, { sha: string; type: string }>();
	for (const line of tree.ok ? tree.out.split('\n') : []) {
		const [meta = '', path] = line.split('\t');
		const [, type = '', sha = ''] = meta.split(' ');
		if (path !== undefined) head.set(path, { sha, type });
	}
	const inHead = paths.filter((path) => head.has(path));
	// The lock on disk is read once, here, and its bytes are what the working-tree check below
	// compares: a lock that cannot be read leaves membership unknown, not empty, and a second read
	// can't fail after this one passed (lock-read-unreadable-is-not-absent, Roger #99438).
	let onDisk: { file: string; text: string } | null;
	try {
		onDisk = lockTextIn(root);
	} catch (err) {
		if (err instanceof ReadError) return unreadable(err.message);
		throw err;
	}
	const file = onDisk?.file ?? paths.find((p) => index.has(p) || inHead.includes(p));
	if (file === undefined) return { kind: 'no-lock' };
	if (!inHead.includes(file)) {
		return unreadable(index.has(file) ? `${file} is not in HEAD` : `${file} is untracked`);
	}
	// HEAD's blob and the index's, in one git call. Anything else at the path is left to `git show`,
	// whose rendering is what a parse refusal has always quoted.
	const atHead = head.get(file);
	const [mode, staging] = index.get(file)?.split(' ') ?? [];
	const headBlob = atHead?.type === 'blob' ? atHead.sha : null;
	const indexBlob = staging !== undefined && mode !== '160000' ? staging : null;
	const read = blobs(root, [headBlob, indexBlob]);
	if (read === null) return unreadable(`git could not read ${file} in ${root}`);
	const shown = (sha: null | string, name: string): string =>
		sha === null ? git(root, ['show', name]).out : (read.get(sha)?.toString() ?? '');
	const path = join(root, file);
	const committed = declaredAt(shown(headBlob, `HEAD:${file}`), path);
	if (typeof committed === 'string') return unreadable(committed);
	// The next commit is made from the index, so a staged join or retirement moves membership
	// whatever the working tree holds (Roger 5Q-3b); both have to agree with HEAD.
	if (!index.has(file)) return unreadable(`${file} is deleted, uncommitted`);
	if (onDisk?.file !== file) return unreadable(`${file} is deleted in the working tree`);
	const staged = declaredAt(shown(indexBlob, `:${file}`), path);
	if (typeof staged === 'string')
		return unreadable(`${file} has staged changes that do not parse`);
	const current = declaredAt(onDisk.text, path);
	if (typeof current === 'string') {
		return unreadable(`${file} has uncommitted changes that do not parse`);
	}
	const same = [...optIn].every(
		(group) =>
			current.has(group) === committed.has(group) &&
			staged.has(group) === committed.has(group),
	);
	return same
		? { groups: committed, kind: 'declared' }
		: unreadable(`${file} has uncommitted changes to the groups it declares`);
}

/** The groups a lock's text declares, or why it does not parse. */
function declaredAt(text: string, path: string): ReadonlySet<string> | string {
	try {
		return new Set(Object.keys(parseLock(text, path).groups));
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

/**
 * One membership answer per repository for a whole invocation, so every declared group reads each
 * lock once (Roger #59791). `optIn` is the manifest's declared groups (committedMembership).
 */
export function membershipReader(optIn: Iterable<string>): (root: string) => Membership {
	const groups: ReadonlySet<string> = new Set(optIn);
	const seen = new Map<string, Membership>();
	return (root) => {
		let answer = seen.get(root);
		if (answer === undefined) {
			answer = committedMembership(root, groups);
			seen.set(root, answer);
		}
		return answer;
	};
}
