/**
 * Which release the owner's write gave each group of a lockless target: `released`, and for a
 * write into a linked worktree, or into a canonical checkout that has not committed it,
 * `releasing` until a reconcile finds the canonical checkout has committed it
 * (a-release-tag-keeps-lockless-copies-behind, clause 3).
 *
 * A target with no lock says nothing about where its copies came from, so the owner records it.
 * The write sets `released` for a group only when every file the group held at the delivered
 * commit is there with the delivered bytes and the target's HEAD commit already holds them, in the
 * same locked record write as `dispatch`, and a write that fails records none. behind-lockless.ts
 * then judges that group against this release instead of its baseline. Kept apart from `roots`,
 * as `dispatch` is (dispatch-record.ts): a `roots` entry is lock-backed, and its presence changes
 * the lost-delivery and departed verdicts.
 *
 * A write into a linked worktree has not reached the canonical checkout yet, and one into the
 * canonical checkout has not been committed there until its HEAD holds it (committed-group.ts), so
 * either goes to `releasing` against the canonical checkout, one entry per checkout written, as
 * pending.ts holds a locked delivery. The reconcile (lib/deliveries/reconcile-released.ts) promotes
 * a group into `released` once the canonical checkout has committed every file of it at the
 * delivered bytes.
 *
 * Both are optional keys of deliveries.json, read and written with the rest of the record:
 * `released: { <root key>: { <directory>: { <group>: { "tag", "commit" } } } }`, and
 * `releasing: { <canonical root key>: { <directory>: [{ "branch", "checkout", "groups" }] } }`,
 * where `groups` holds `{ <group>: { "tag", "commit" } }`. A malformed entry fails the read.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import { asBaseline, type Baseline, isRecord } from './release-ref.ts';

/** One fleet root's recorded releases: by directory, then by group. */
export type Releases = Record<string, Record<string, Baseline>>;

/** A write's releases into one linked worktree, held under its canonical checkout. */
export interface Releasing {
	branch: string;
	checkout: string;
	groups: Record<string, Baseline>;
}

/** One canonical fleet root's held releases, by directory. */
export type ReleasingSection = Record<string, Releasing[]>;

/** The two keys this module owns in the record, by root key. */
export interface ReleasedParts {
	released: Record<string, Releases>;
	releasing: Record<string, ReleasingSection>;
}

function entries(value: unknown, where: string): [string, unknown][] {
	if (!isRecord(value)) throw new Error(`${where} must be an object.`);
	return Object.entries(value);
}

function groupsOf(value: unknown, where: string): Record<string, Baseline> {
	return Object.fromEntries(
		entries(value, where).map(([group, release]) => [
			group,
			asBaseline(release, `${where}: ${group}`),
		]),
	);
}

function asReleasing(value: unknown, where: string): Releasing {
	const branch = isRecord(value) ? value['branch'] : undefined;
	const checkout = isRecord(value) ? value['checkout'] : undefined;
	if (
		!isRecord(value) ||
		Object.keys(value).length !== 3 ||
		typeof branch !== 'string' ||
		typeof checkout !== 'string' ||
		checkout === ''
	) {
		throw new Error(`${where}: expected only "branch", "checkout" and "groups".`);
	}
	return { branch, checkout, groups: groupsOf(value['groups'], `${where}: groups`) };
}

/** Both keys from a parsed record, checked in full; fromEntries keeps a name like __proto__ plain. */
export function readReleasedParts(parsed: Record<string, unknown>, path: string): ReleasedParts {
	const released = parsed['released'] ?? {};
	const releasing = parsed['releasing'] ?? {};
	return {
		released: Object.fromEntries(
			entries(released, `${path}: released`).map(([root, section]) => [
				root,
				Object.fromEntries(
					entries(section, `${path}: released under ${root}`).map(
						([directory, groups]) => [
							directory,
							groupsOf(groups, `${path}: released ${directory} under ${root}`),
						],
					),
				),
			]),
		),
		releasing: Object.fromEntries(
			entries(releasing, `${path}: releasing`).map(([root, section]) => [
				root,
				Object.fromEntries(
					entries(section, `${path}: releasing under ${root}`).map(
						([directory, list]) => {
							const where = `${path}: releasing ${directory} under ${root}`;
							if (!Array.isArray(list)) throw new Error(`${where} must be a list.`);
							return [directory, list.map((entry) => asReleasing(entry, where))];
						},
					),
				),
			]),
		),
	};
}

/** `map[name]` only where `name` is the map's own key: never a member of its prototype. */
export function ownValue<T>(map: Record<string, T>, name: string): T | undefined {
	return Object.hasOwn(map, name) ? map[name] : undefined;
}

/** Stores `value` as `map`'s own key, even for a name such as `__proto__` that assignment would not. */
export function setOwn<T>(map: Record<string, T>, name: string, value: NoInfer<T>): void {
	Object.defineProperty(map, name, {
		configurable: true,
		enumerable: true,
		value,
		writable: true,
	});
}

/** `record` with its own keys sorted and each value put in its written form. */
export function sortedKeys<T, U>(
	record: Record<string, T>,
	each: (value: T) => U,
): Record<string, U> {
	return Object.fromEntries(
		Object.keys(record)
			.sort()
			.map((key) => [key, each(record[key] as T)]),
	);
}

function nonEmpty<T>(record: Record<string, T>, size: (value: T) => number): Record<string, T> {
	return Object.fromEntries(Object.entries(record).filter(([, value]) => size(value) > 0));
}

function release(value: Baseline): Baseline {
	return { commit: value.commit, tag: value.tag };
}

/** Both keys as the record writes them: sorted, empty sections dropped, absent when empty. */
export function writtenReleasedParts(parts: ReleasedParts): Partial<ReleasedParts> {
	const released = nonEmpty(
		sortedKeys(parts.released, (section) =>
			sortedKeys(
				nonEmpty(section, (groups) => Object.keys(groups).length),
				(groups) => sortedKeys(groups, release),
			),
		),
		(section) => Object.keys(section).length,
	);
	const releasing = nonEmpty(
		sortedKeys(parts.releasing, (section) =>
			sortedKeys(
				nonEmpty(section, (list) => list.length),
				(list) =>
					[...list]
						.sort((a, b) => a.checkout.localeCompare(b.checkout))
						.map((entry) => ({
							branch: entry.branch,
							checkout: entry.checkout,
							groups: sortedKeys(entry.groups, release),
						})),
			),
		),
		(section) => Object.keys(section).length,
	);
	return {
		...(Object.keys(released).length === 0 ? {} : { released }),
		...(Object.keys(releasing).length === 0 ? {} : { releasing }),
	};
}

/** A release a write settled into one lockless target's group. */
export interface ReleaseWrite {
	/** The canonical checkout's directory and fleet root key: the target's own, unless a worktree. */
	directory: string;
	fleetRootKey: string;
	group: string;
	/** Set for a linked worktree: its release is held in `releasing` until reconciled. */
	held?: { branch: string; checkout: string };
	release: Baseline;
}

/**
 * `parts` with `writes` applied, each replacing its group: into `released`, or into the held entry
 * of the worktree written, one per checkout as `keyOf` resolves it (deliveries.ts rootKey).
 */
export function withReleases(
	parts: ReleasedParts,
	writes: ReleaseWrite[],
	keyOf: (path: string) => string,
): ReleasedParts {
	const released = structuredClone(parts.released);
	const releasing = structuredClone(parts.releasing);
	for (const { directory, fleetRootKey, group, held, release: given } of writes) {
		if (held === undefined) {
			const section = ownValue(released, fleetRootKey) ?? {};
			setOwn(section, directory, { ...ownValue(section, directory), [group]: given });
			setOwn(released, fleetRootKey, section);
			continue;
		}
		const section = ownValue(releasing, fleetRootKey) ?? {};
		const list = ownValue(section, directory) ?? [];
		const mine = list.find((entry) => keyOf(entry.checkout) === keyOf(held.checkout));
		const others = list.filter((entry) => entry !== mine);
		setOwn(section, directory, [
			...others,
			{ ...held, groups: { ...mine?.groups, [group]: given } },
		]);
		setOwn(releasing, fleetRootKey, section);
	}
	return { released, releasing };
}
