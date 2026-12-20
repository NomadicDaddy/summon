import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import type { BoardChange, BoardItem } from './board-model.ts';

import {
	discardBoardTemps,
	prepareBoardFile,
	type PreparedBoardFile,
	publishBoardArchive,
} from './board-durable-files.ts';
import { boardArchiveDigest, boardChangeSchema, boardItemSchema } from './board-model.ts';
import { missing } from './mail-files.ts';
import { storageRoot } from './store.ts';

const shardSize = 32;
const cardKey = z.string().regex(/^[0-9a-f]{32}$/);
const digit = z.string().regex(/^[0-9a-f]$/);
const entrySchema = z.object({ key: cardKey, digest: boardArchiveDigest }).strict();
const nodeSchema = z.discriminatedUnion('kind', [
	z
		.object({ kind: z.literal('leaf'), entries: z.array(entrySchema).min(1).max(shardSize) })
		.strict(),
	z.object({ kind: z.literal('branch'), children: z.record(digit, boardArchiveDigest) }).strict(),
]);
const retiredSchema = z
	.object({
		item: boardItemSchema,
		history: z.array(boardChangeSchema),
	})
	.strict();
type Entry = z.infer<typeof entrySchema>;
type ArchiveNode = z.infer<typeof nodeSchema>;
type Retired = z.infer<typeof retiredSchema>;

const keyFor = (id: string): string => cardKey.parse(id.replaceAll('-', '').toLowerCase());
const hash = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const objectPath = (digest: string): string =>
	join(storageRoot(), 'board', `retirement-${boardArchiveDigest.parse(digest)}.json`);

async function readObject<T>(
	digest: string,
	schema: z.ZodType<T>,
	path = objectPath(digest),
): Promise<T> {
	const raw = await readFile(path);
	if (hash(raw) !== digest)
		throw new Error(`Board retirement archive failed its digest check for ${digest}.`);
	return schema.parse(JSON.parse(raw.toString('utf8')) as unknown);
}

async function stageObject<T>(
	value: T,
	schema: z.ZodType<T>,
	files: Map<string, PreparedBoardFile>,
): Promise<string> {
	const raw = JSON.stringify(schema.parse(value));
	const digest = hash(raw);
	if (files.has(digest)) return digest;
	try {
		await readObject(digest, schema);
	} catch (error: unknown) {
		if (!missing(error)) throw error;
	}
	// Even an equal file left by an interrupted earlier attempt needs a durability barrier.
	const prepared = await prepareBoardFile(objectPath(digest), raw);
	files.set(digest, prepared);
	await readObject(digest, schema, prepared.from);
	return digest;
}

async function readNode(digest: string, prefix: string): Promise<ArchiveNode> {
	const node = await readObject(digest, nodeSchema);
	if (node.kind === 'leaf') {
		let previous = '';
		for (const { key } of node.entries) {
			if (!key.startsWith(prefix) || key <= previous)
				throw new Error('Board retirement archive index is inconsistent.');
			previous = key;
		}
	} else if (prefix.length >= 32 || Object.keys(node.children).length === 0) {
		throw new Error('Board retirement archive index is inconsistent.');
	}
	return node;
}

async function readRetired({ key, digest }: Entry): Promise<Retired> {
	const retired = await readObject(digest, retiredSchema);
	if (
		keyFor(retired.item.id) !== key ||
		retired.item.state !== 'done' ||
		retired.history.some((change) => change.itemId !== retired.item.id)
	)
		throw new Error('Board retirement archive references a different card.');
	return retired;
}

export async function retiredBoardCard(
	root: string | undefined,
	id: string,
): Promise<Retired | undefined> {
	const key = keyFor(id);
	let digest = root;
	let prefix = '';
	while (digest !== undefined) {
		const node = await readNode(digest, prefix);
		if (node.kind === 'leaf') {
			const entry = node.entries.find((candidate) => candidate.key === key);
			return entry && readRetired(entry);
		}
		const digit = key.charAt(prefix.length);
		prefix += digit;
		digest = node.children[digit];
	}
	return undefined;
}

async function updateNode(
	digest: string | undefined,
	prefix: string,
	added: Entry[],
	files: Map<string, PreparedBoardFile>,
): Promise<string> {
	const node = digest && (await readNode(digest, prefix));
	const entries = node && node.kind === 'leaf' ? [...node.entries, ...added] : added;
	const keys = new Set(entries.map(({ key }) => key));
	if (keys.size !== entries.length)
		throw new Error('Board retirement would replace an archived card.');
	if ((!node || node.kind === 'leaf') && entries.length <= shardSize)
		return stageObject(
			{ kind: 'leaf', entries: entries.sort((a, b) => a.key.localeCompare(b.key)) },
			nodeSchema,
			files,
		);

	const children = node && node.kind === 'branch' ? { ...node.children } : {};
	const groups = new Map<string, Entry[]>();
	for (const entry of entries) {
		const digit = entry.key.charAt(prefix.length);
		const group = groups.get(digit) ?? [];
		group.push(entry);
		groups.set(digit, group);
	}
	for (const [digit, group] of groups)
		children[digit] = await updateNode(children[digit], prefix + digit, group, files);
	return stageObject({ kind: 'branch', children }, nodeSchema, files);
}

/** Only the root committed with Board state makes these staged objects reachable. */
export async function stageRetirement(
	root: string | undefined,
	items: BoardItem[],
	history: BoardChange[],
): Promise<string> {
	const entries: Entry[] = [];
	const files = new Map<string, PreparedBoardFile>();
	try {
		for (const item of items)
			entries.push({
				key: keyFor(item.id),
				digest: await stageObject(
					{ item, history: history.filter((change) => change.itemId === item.id) },
					retiredSchema,
					files,
				),
			});
		const nextRoot = await updateNode(root, '', entries, files);
		await publishBoardArchive([...files.values()]);
		return nextRoot;
	} finally {
		await discardBoardTemps([...files.values()]);
	}
}

/** Ordered traversal starts at the previous examined key without walking earlier shards. */
export async function* retiredBoardEntries(
	digest: string,
	after: string,
	prefix = '',
): AsyncGenerator<{ key: string; read: () => Promise<Retired> }> {
	const node = await readNode(digest, prefix);
	if (node.kind === 'leaf') {
		for (const entry of node.entries)
			if (entry.key > after) yield { key: entry.key, read: () => readRetired(entry) };
		return;
	}
	for (const [digit, child] of Object.entries(node.children).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const next = prefix + digit;
		if (next >= after.slice(0, next.length)) yield* retiredBoardEntries(child, after, next);
	}
}

/** Skip nonmatching shards, so Jump never scans unrelated card snapshots. */
export async function* retiredBoardPrefix(
	digest: string,
	wanted: string,
	prefix = '',
): AsyncGenerator<BoardItem> {
	const node = await readNode(digest, prefix);
	if (node.kind === 'leaf') {
		for (const entry of node.entries)
			if (entry.key.startsWith(wanted)) yield (await readRetired(entry)).item;
		return;
	}
	for (const [digit, child] of Object.entries(node.children).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const next = prefix + digit;
		if (wanted.startsWith(next) || next.startsWith(wanted))
			yield* retiredBoardPrefix(child, wanted, next);
	}
}
