/**
 * What a group needs from a target's own root .gitignore: the manifest's `gitignore`, lines to hold
 * and paths those lines must leave ignored. The runner writes .smokestack-result.json and files
 * beside it on every gate run, and refuses to start where git does not ignore them, so a target
 * that takes the runner takes these lines with it (record gate-run-writes-a-result-file, clause 5).
 *
 * THE CHECK. A target the group reaches is `unignored` when its .gitignore lacks one of the lines
 * (none equals it, read as git reads a line: trailing white space dropped, leading white space part
 * of the pattern), or when git, asked, tracks one of the paths or does not ignore it, in the
 * checkout or in a fresh clone of its HEAD (ignores-git.ts).
 * The first is writable: the finding carries the missing lines and the paths. The rest are not: a
 * later pattern overrides the lines, the file is committed, or the edit is not, and only the target
 * can settle that.
 * Neither is fatal. Like an absent file it is a rollout gap, and the runner's own refusal (exit 2)
 * is the backstop where one is missed.
 *
 * THE WRITE takes the .gitignore before any other file of the group. It appends the missing lines,
 * after a line break if the file lacks a final one and in the file's own line ending, under the
 * same refusal of uncommitted changes as a delivered file, never through a link or into anything
 * but a regular file, and then asks git again. A target whose
 * .gitignore cannot be made to ignore the paths (unwritable, refused, or still not ignoring them)
 * gets none of the group's other files on this run, so its runner and its lock stay as they were
 * rather than becoming a runner that refuses to start (Roger #84920). Nothing settles the edit:
 * the target commits it, and the line written for it says so (Morticia #84919).
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { existsSync, lstatSync, readFileSync, type Stats, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { Finding } from './check.ts';
import type { SharedCoreGroup } from './manifest.ts';
import type { Target } from './targets.ts';

import { notIgnored, notIgnoredAtHead } from './ignores-git.ts';
import { assertLockablePath } from './manifest-file.ts';

export interface GitignoreNeed {
	lines: string[];
	paths: string[];
}

function isStrings(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(item) =>
				typeof item === 'string' &&
				item !== '' &&
				item.trim() === item &&
				!/[\r\n]/u.test(item),
		)
	);
}

/** The manifest's `gitignore` for a group, validated; nothing when the group declares none. */
export function asGitignore(raw: unknown, where: string): { gitignore?: GitignoreNeed } {
	if (raw === undefined) return {};
	const need = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	const { lines, paths } = need;
	if (Object.keys(need).length !== 2 || !isStrings(lines) || !isStrings(paths)) {
		throw new Error(
			`shared-core-manifest.json: ${where} gitignore must be { lines, paths }, each a ` +
				'non-empty list of one-line strings with no white space around them.',
		);
	}
	// A folder is named with a trailing /, so git is asked about the folder itself; the rest is held
	// to the form every manifest path takes.
	for (const path of paths) {
		const folder = path.endsWith('/') ? path.slice(0, -1) : path;
		assertLockablePath(folder, `${where} gitignore`);
	}
	return { gitignore: { lines, paths } };
}

/**
 * Which of `lines` a .gitignore's `text` lacks (all of them where there is no text), reading its
 * lines as git does: trailing white space (a CR included) dropped, leading kept.
 */
export function missingLines(text: null | string, lines: string[]): string[] {
	const held = new Set((text ?? '').split('\n').map((line) => line.trimEnd()));
	return lines.filter((line) => !held.has(line));
}

/** The one `unignored` finding a target gets for `group`, or none when it needs nothing. */
export function ignoreFindings(group: SharedCoreGroup, target: Target): Finding[] {
	const need = group.gitignore;
	if (need === undefined) return [];
	const destination = join(target.path, '.gitignore');
	const base = { group: group.name, kind: 'unignored' as const, target: target.directory };
	// A link or a directory is never read or written here; only git says whether it ignores.
	const unfit = unfitDestination(destination, '.gitignore');
	if (unfit === null) {
		const text = existsSync(destination) ? readFileSync(destination, 'utf8') : null;
		const missing = missingLines(text, need.lines);
		if (missing.length > 0) {
			const detail = `.gitignore lacks ${missing.join(' and ')}`;
			return [
				{ ...base, destination, detail, gitignore: { lines: missing, paths: need.paths } },
			];
		}
	}
	const because = unfit === null ? ', though .gitignore holds the lines' : '';
	const { tracked, unignored } = notIgnored(target.path, need.paths, because);
	const problems = [...(unfit === null ? [] : [unfit]), ...tracked, ...unignored];
	// What a fresh clone gets is HEAD's: lines only on disk, or a negation only the checkout has
	// dropped, leave its runner refusing to start (Morticia #84967, Roger #85165). No write settles
	// that; the target commits its edit.
	const atHead = notIgnoredAtHead(target.path, need.paths);
	if (atHead !== null) problems.push(atHead);
	return problems.length === 0 ? [] : [{ ...base, detail: problems.join('; ') }];
}

/** `text` with `lines` after it, in its own line ending, starting on a line of their own. */
export function withLines(text: string, lines: string[]): string {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const gap = text === '' || text.endsWith('\n') ? '' : eol;
	return `${text}${gap}${lines.join(eol)}${eol}`;
}

/**
 * Why the write will not append to `destination`, or null when it may: it is absent, or one regular
 * file with one name. A link (symbolic or hard) would carry the edit to some other file, and a
 * directory or device is not a .gitignore to append to (Roger #84966).
 */
function unfitDestination(destination: string, name: string): null | string {
	let stat: Stats;
	try {
		stat = lstatSync(destination);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		return `${name} could not be inspected (${err instanceof Error ? err.message : String(err)})`;
	}
	if (stat.isSymbolicLink())
		return `${name} is a symbolic link; the write edits only a plain file`;
	if (!stat.isFile()) return `${name} is not a regular file`;
	if (stat.nlink > 1)
		return `${name} has ${stat.nlink} hard links; the edit would reach the others`;
	return null;
}

export interface IgnoreOutcome {
	blocked: Finding[];
	/** Targets that get none of the group's other files on this run, each with why. */
	held: Map<string, string>;
	written: Finding[];
}

/**
 * Settles every `unignored` finding of a group's report before any other file is written:
 * `isDirty` is the writer's refusal of uncommitted changes (write.ts).
 */
export function applyIgnores(
	findings: Finding[],
	fleetRoot: string,
	dryRun: boolean,
	isDirty: (targetRoot: string, relativePath: string) => boolean,
): IgnoreOutcome {
	const outcome: IgnoreOutcome = { blocked: [], held: new Map(), written: [] };
	const refuse = (finding: Finding, why: string): void => {
		outcome.blocked.push({ ...finding, detail: why });
		outcome.held.set(finding.target, why);
	};
	for (const finding of findings) {
		if (finding.kind !== 'unignored') continue;
		const { destination, gitignore } = finding;
		if (destination === undefined || gitignore === undefined) {
			refuse(finding, finding.detail);
			continue;
		}
		const root = join(fleetRoot, finding.target);
		const name = relative(root, destination).replaceAll('\\', '/');
		let dirty: boolean;
		try {
			dirty = isDirty(root, name);
		} catch (err) {
			refuse(finding, err instanceof Error ? err.message : String(err));
			continue;
		}
		if (dirty) {
			refuse(finding, `${name} has uncommitted changes this write would add to`);
			continue;
		}
		const unfit = unfitDestination(destination, name);
		if (unfit !== null) {
			refuse(finding, unfit);
			continue;
		}
		// A tracked path stays unignored whatever is added, so it is refused before the edit.
		const { tracked } = notIgnored(root, gitignore.paths);
		if (tracked.length > 0) {
			refuse(finding, tracked.join('; '));
			continue;
		}
		if (!dryRun) {
			const text = existsSync(destination) ? readFileSync(destination, 'utf8') : '';
			writeFileSync(destination, withLines(text, gitignore.lines));
			const { unignored } = notIgnored(root, gitignore.paths);
			if (unignored.length > 0) {
				refuse(
					finding,
					`added ${gitignore.lines.join(' and ')}, yet ${unignored.join('; ')}. The lines ` +
						`stay in ${name}, which later writes refuse until ${finding.target} commits ` +
						'or reverts them',
				);
				continue;
			}
		}
		const added = `${dryRun ? 'would add' : 'added'} ${gitignore.lines.join(' and ')} to ${name}`;
		outcome.written.push({
			...finding,
			detail: `${added}; the edit is ${finding.target}'s to commit`,
		});
	}
	return outcome;
}
