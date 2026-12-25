/**
 * The shape of deliveries.json's entries, checked on every read and put in one written form on
 * every write: a confirmed delivery (`roots`) and a delivery into a linked worktree still pending
 * in its canonical checkout (`pending`, pending.ts). Both maps are validated in full wherever the
 * record is read, so no write carries a malformed entry through unseen (Roger, 95427f3).
 * Each root's `dispatch` section (dispatch-record.ts) is checked here the same way.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { DeliveredGroup, DeliveredTarget } from './deliveries.ts';
import type { DispatchSection, HookDispatch } from './dispatch-record.ts';

import { ownValue, setOwn, sortedKeys } from './released-record.ts';

/** One delivery into a linked worktree: the confirmed shape plus the checkout and branch written. */
export interface PendingDelivery extends DeliveredTarget {
	branch: string;
	checkout: string;
}

/** By canonical root key, then directory: every pending delivery, one per checkout. */
export type PendingRecord = Record<string, Record<string, PendingDelivery[]>>;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One recorded delivery, checked field by field; throws naming `where`. */
export function asTarget(raw: unknown, where: string): DeliveredTarget {
	const fail = (message: string): never => {
		throw new Error(`${where} ${message}`);
	};
	if (!isRecord(raw)) return fail('must be an object.');
	const { commit, groups, version } = raw;
	if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/u.test(commit)) {
		return fail('commit must be 40 hex characters.');
	}
	if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) {
		return fail('version must be three numbers, as in 1.2.3.');
	}
	if (!isRecord(groups)) return fail('groups must be an object.');
	const read: DeliveredTarget['groups'] = {};
	for (const [name, group] of Object.entries(groups)) {
		if (!isRecord(group)) return fail(`group '${name}' must be an object.`);
		const { claim, paths } = group;
		if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
			return fail(`group '${name}' paths must be a list of paths.`);
		}
		if (claim !== undefined && claim !== 'local-chain') {
			return fail(`group '${name}' claim is not one a write records.`);
		}
		setOwn(read, name, {
			paths: paths as string[],
			...(claim === undefined ? {} : { claim }),
		});
	}
	return { commit, groups: read, version };
}

function asPending(raw: unknown, where: string): PendingDelivery {
	if (!isRecord(raw)) throw new Error(`${where} must be an object.`);
	const { branch, checkout } = raw;
	if (typeof checkout !== 'string' || checkout === '') {
		throw new Error(`${where} checkout must name the checkout written.`);
	}
	if (typeof branch !== 'string' || branch === '') {
		throw new Error(`${where} branch must name the branch written.`);
	}
	return { ...asTarget(raw, where), branch, checkout };
}

/** The whole `pending` map, checked in full. Throws on any entry it cannot vouch for. */
export function readPendingMap(raw: unknown, path: string): PendingRecord {
	if (!isRecord(raw)) throw new Error(`${path}: pending must be an object.`);
	const read: PendingRecord = {};
	for (const [root, section] of Object.entries(raw)) {
		if (!isRecord(section)) throw new Error(`${path}: pending ${root} must be an object.`);
		const directories: Record<string, PendingDelivery[]> = {};
		for (const [directory, list] of Object.entries(section)) {
			const where = `${path}: pending ${directory} under ${root}`;
			if (!Array.isArray(list)) throw new Error(`${where} must be a list.`);
			const held = list.map((entry, i) => asPending(entry, `${where} [${String(i)}]`));
			setOwn(directories, directory, held);
		}
		setOwn(read, root, directories);
	}
	return read;
}

function writtenGroups(groups: Record<string, DeliveredGroup>): Record<string, unknown> {
	return sortedKeys(groups, (group) => ({
		...(group.claim === undefined ? {} : { claim: group.claim }),
		paths: [...group.paths].sort(),
	}));
}

/** The written form of `pending`: keys sorted, lists by checkout, empty sections dropped. */
export function writtenPending(record: PendingRecord): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const root of Object.keys(record).sort()) {
		const section: Record<string, unknown> = {};
		const held = ownValue(record, root) ?? {};
		for (const directory of Object.keys(held).sort()) {
			const list = [...(ownValue(held, directory) ?? [])].sort((a, b) =>
				a.checkout.localeCompare(b.checkout),
			);
			if (list.length === 0) continue;
			const written = list.map((entry) => ({
				branch: entry.branch,
				checkout: entry.checkout,
				commit: entry.commit,
				groups: writtenGroups(entry.groups),
				version: entry.version,
			}));
			setOwn(section, directory, written);
		}
		if (Object.keys(section).length > 0) setOwn(out, root, section);
	}
	return out;
}

function asHook(raw: unknown, where: string): HookDispatch {
	const hash = isRecord(raw) ? raw['hash'] : undefined;
	if (
		!isRecord(raw) ||
		typeof raw['identical'] !== 'boolean' ||
		(hash !== null && (typeof hash !== 'string' || !/^[0-9a-f]{64}$/u.test(hash)))
	) {
		throw new Error(`${where}: expected { hash: sha256 or null, identical: boolean }.`);
	}
	const reaches = raw['reaches'];
	if (reaches === undefined) return { hash, identical: raw['identical'] };
	if (!Array.isArray(reaches) || reaches.some((name) => typeof name !== 'string')) {
		throw new Error(`${where}: reaches must be an array of file names.`);
	}
	return { hash, identical: raw['identical'], reaches: reaches as string[] };
}

/** One fleet root's dispatch section, checked in full as it is read. */
export function asDispatchSection(raw: unknown, where: string): DispatchSection {
	if (!isRecord(raw)) throw new Error(`${where}: dispatch must be an object.`);
	const section: DispatchSection = {};
	for (const [directory, target] of Object.entries(raw)) {
		const at = `${where}: dispatch for ${directory}`;
		const folder = isRecord(target) ? target['folder'] : undefined;
		if (
			!isRecord(target) ||
			!isRecord(target['hooks']) ||
			(folder !== null && typeof folder !== 'string')
		) {
			throw new Error(`${at}: expected { folder: string or null, hooks: object }.`);
		}
		const hooks: Record<string, HookDispatch> = {};
		for (const [name, hook] of Object.entries(target['hooks'])) {
			setOwn(hooks, name, asHook(hook, `${at}, hook ${name}`));
		}
		setOwn(section, directory, { folder, hooks });
	}
	return section;
}
