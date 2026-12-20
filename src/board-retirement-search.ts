import { z } from 'zod';

import type { BoardItem } from './board-model.ts';

import { archiveRoot, readBoardDocument } from './board-document.ts';
import { boardArchiveDigest } from './board-model.ts';
import { retiredBoardEntries, retiredBoardPrefix } from './board-retirement-archive.ts';
import { boardQuery, matchBoardItem } from './desktop/board-search-match.ts';
import { JUMP_LIMIT, type JumpCard } from './desktop/jump-resolve.ts';

export interface RetiredBoardPage {
	items: BoardItem[];
	next: string | null;
}

const pageSize = 10;
const scanBudget = 64;
const byteBudget = 4 * 1024 * 1024;
const querySchema = z.string().trim().min(1).max(300);
const cursorSchema = z
	.object({
		root: boardArchiveDigest,
		query: z.string().min(1).max(600),
		owner: z.string().max(64),
		after: z.string().regex(/^[0-9a-f]{32}$/),
	})
	.strict();

export async function findRetiredBoardCards(rawPrefix: unknown): Promise<JumpCard[]> {
	const prefix = z
		.string()
		.regex(/^[a-f0-9-]{2,36}$/)
		.parse(rawPrefix);
	const stripped = prefix.replaceAll('-', '');
	if (stripped.length < 2 || stripped.length > 32) return [];
	const key = stripped.padEnd(32, '0');
	const uuid = [
		key.slice(0, 8),
		key.slice(8, 12),
		key.slice(12, 16),
		key.slice(16, 20),
		key.slice(20),
	].join('-');
	if (!uuid.startsWith(prefix)) return [];
	const root = archiveRoot(await readBoardDocument());
	const matches: JumpCard[] = [];
	if (!root) return matches;
	for await (const item of retiredBoardPrefix(root, stripped)) {
		matches.push({
			archived: true,
			id: item.id,
			owner: item.owner,
			state: item.state,
			title: item.title,
		});
		if (matches.length > JUMP_LIMIT) break;
	}
	return matches;
}

export async function searchRetiredBoard(
	rawQuery: unknown,
	rawCursor: unknown = null,
	rawOwner: unknown = '',
): Promise<RetiredBoardPage> {
	const query = boardQuery(querySchema.parse(rawQuery));
	const owner = z.string().max(64).parse(rawOwner);
	const cursor =
		rawCursor === null
			? null
			: cursorSchema.parse(
					JSON.parse(
						Buffer.from(
							z
								.string()
								.regex(/^[A-Za-z0-9_-]{1,3000}$/)
								.parse(rawCursor),
							'base64url',
						).toString('utf8'),
					) as unknown,
				);
	const data = await readBoardDocument();
	const root = archiveRoot(data);
	if (cursor && (cursor.root !== root || cursor.query !== query || cursor.owner !== owner))
		throw new Error('Archived Board search changed. Start a new search.');
	if (!root) return { items: [], next: null };
	const items: BoardItem[] = [];
	let after = cursor?.after ?? '';
	let scanned = 0;
	let bytes = 0;
	const nextPage = (): RetiredBoardPage => ({
		items,
		next: Buffer.from(JSON.stringify({ root, query, owner, after })).toString('base64url'),
	});
	for await (const entry of retiredBoardEntries(root, after)) {
		if (items.length === pageSize || scanned === scanBudget) return nextPage();
		const { item } = await entry.read();
		if ((!owner || item.owner === owner) && matchBoardItem(item, query, data.items)) {
			const archived = { ...item, archived: true };
			const size = Buffer.byteLength(JSON.stringify(archived));
			if (items.length && bytes + size > byteBudget) return nextPage();
			items.push(archived);
			bytes += size;
		}
		scanned++;
		after = entry.key;
	}
	return { items, next: null };
}
