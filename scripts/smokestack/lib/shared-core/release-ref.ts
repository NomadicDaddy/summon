/**
 * A release as the owner's records name it: a v* tag and the full commit it peeled to. A lockless
 * group's baseline is one (behind-lockless.ts). Split out of behind-lockless.ts so a record can
 * read one without importing the judge.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */

export interface Baseline {
	/** The full commit `refs/tags/<tag>` peeled to when the baseline was recorded. */
	commit: string;
	tag: string;
}

const TAG = /^v[0-9A-Za-z][0-9A-Za-z.+-]*$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

/** Whether `name` is a tag a baseline may name: v*, of letters, digits and `.+-` only. */
export function isReleaseTag(name: string): boolean {
	return TAG.test(name);
}

/** -1, 0 or 1 as release tag `a` is older than, the same as or newer than `b`, by number. */
export function compareTags(a: string, b: string): number {
	const [x, y] = [a, b].map((tag) => tag.replace(/^v/u, '').split(/[.+-]/u).map(Number));
	for (let i = 0; i < 3; i += 1) {
		const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
		if (d !== 0) return Math.sign(d);
	}
	return 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** `value` as a baseline: only a v* `tag` and a full `commit`. Throws, naming `where`, otherwise. */
export function asBaseline(value: unknown, where: string): Baseline {
	const tag = isRecord(value) ? value['tag'] : undefined;
	const commit = isRecord(value) ? value['commit'] : undefined;
	if (
		!isRecord(value) ||
		Object.keys(value).length !== 2 ||
		typeof tag !== 'string' ||
		!isReleaseTag(tag) ||
		typeof commit !== 'string' ||
		!COMMIT.test(commit)
	) {
		throw new Error(`${where}: expected only "tag", a v* tag, and "commit", a full commit id.`);
	}
	return { commit, tag };
}
